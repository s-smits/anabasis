/**
 * Set a campaign's tasks apart for its next comparison: hold the pack's tasks out, release practice
 * and report the scored draw's size. A person refuses a held-out task with no valid answer here:
 * `--infeasible <task id>` refuses it for good; it repeats and is logged with `--note`.
 *
 *   bun tools/campaign/prepare.ts --name <campaign> --practice 6
 */
import { draftOf } from "#src/examiner/draft.ts";
import { feasibleOf } from "#src/examiner/write.ts";
import { textFiles } from "#src/kernel/answer-files.ts";
import { contractHash } from "#src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { poolOf, releaseOrder } from "#src/kernel/reports.ts";
import { SIZE, sizeLines } from "#src/kernel/size.ts";
import { calibratedTasks } from "#src/kernel/solves.ts";
import { admissionsOf, packageGate, taskSets, taskStates, taskVersion } from "#src/kernel/task.ts";
import { pooled } from "#src/meta/pool.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { openCampaign, PACK_OPTIONS, packNamed } from "./campaign.ts";
import { exampleId } from "./exam.ts";
import { type Campaign, COMPARISON_OPTIONS } from "./round.ts";
import { recordedSetting, targetNamed } from "./setting.ts";

type Recorder = (kind: EventKind, data: Parameters<typeof append>[2]) => void;
type Packages = ReadonlyMap<string, ReturnType<Campaign["pack"]>>;

export const PRACTICE = 6;
const OPTIONS = {
  ...PACK_OPTIONS,
  practice: { type: "string", default: String(PRACTICE) },
  level: COMPARISON_OPTIONS.level,
  target: COMPARISON_OPTIONS.target,
  infeasible: { type: "string", multiple: true },
  note: { type: "string" },
} as const;

/** Tasks no gate has read, including one a killed command proposed and left before its gate. */
export function ungated(campaign: Pick<Campaign, "tasks" | "pack">, events: readonly LogEvent[]) {
  const gated = admissionsOf(events);
  const calibrated = calibratedTasks(events);
  return campaign.tasks
    .map(campaign.pack)
    .filter((task) => !gated.has(taskVersion(task)) && !calibrated.has(task.taskId));
}

function proposeUngated(campaign: Campaign, events: readonly LogEvent[], record: Recorder): void {
  const [known, fresh] = [taskStates(events), ungated(campaign, events)];
  let refused = 0;
  for (const task of fresh) {
    const version = taskVersion(task);
    if (!known.has(version)) record("task.proposed", { version, taskId: task.taskId, family: task.family });
    const packaged = packageGate(campaign.contract, task);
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
}

async function verifyAccepted(
  campaign: Campaign,
  events: readonly LogEvent[],
  packages: Packages,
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
    const { version, task, verdict, answer, files } = passed;
    record("task.feasible", {
      version,
      ...feasibleOf(campaign.log, campaign.contract, verdict, answer, files),
    });
    console.log(
      `${task.taskId}: an accepted answer passes today's verifier, so a valid answer to it is on record`,
    );
  }
  return true;
}

function refuseInfeasible(
  packages: Packages,
  events: readonly LogEvent[],
  input: {
    readonly taskIds: readonly string[];
    readonly note: string | undefined;
    readonly record: Recorder;
  },
): void {
  if (input.taskIds.length === 0) return;
  const versionById = new Map<string, string>();
  for (const [version, task] of packages) {
    if (!versionById.has(task.taskId)) versionById.set(task.taskId, version);
  }
  const held = new Set(taskSets(events).held);
  for (const taskId of input.taskIds) {
    const version = versionById.get(taskId);
    if (version === undefined || !held.has(version)) {
      throw new Error(`${taskId} is no held-out task of this campaign, and only one is labelled`);
    }
    input.record("task.state", {
      version,
      state: "refused",
      reason: `a person read the task as infeasible${input.note === undefined ? "" : `: ${input.note}`}`,
    });
    held.delete(version);
    console.log(`${taskId}: refused as infeasible`);
  }
}

/**
 * `heldBack`, from the host's own release (`releasePendingPractice`), is read on the events the
 * release takes its tasks from, with no wait before its appends, so a comparison started meanwhile
 * cannot lose a task it drew after its terms were fixed (rule 4).
 */
export async function prepareCommand(
  args: readonly string[],
  heldBack: (events: readonly LogEvent[]) => boolean = () => false,
): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const practice = Number(values.practice);
  if (!Number.isInteger(practice) || practice < 0) {
    throw new Error(`--practice ${values.practice}: the practice tasks are a whole number`);
  }
  const campaign = await openCampaign(packNamed(values));
  const { log, contract } = campaign;
  let events = read(log, TRACE_KINDS);
  const record: Recorder = (kind, data) => {
    events.push(append(log, kind, data));
  };
  proposeUngated(campaign, events, record);

  const packages = campaign.packages();
  if (await verifyAccepted(campaign, events, packages, record)) events = read(log, TRACE_KINDS);
  const [before, currentPool] = [taskSets(events), poolOf(events)];

  const infeasible = values.infeasible ?? [];
  const target = targetNamed(values.target ?? String(recordedSetting(events)?.target ?? SIZE.tasks));
  const pool = currentPool.frontier;
  const missing =
    infeasible.length > 0 || heldBack(events) ? 0 : Math.max(0, practice - before.released.length);
  const released = Math.min(missing, Math.floor(pool.length / 2));
  const picked = releaseOrder(events, pool, released, `${contractHash(contract)}:practice`);
  for (const [version, why] of picked) {
    record("task.state", { version, state: "released" });
    console.log(`${packages.get(version)?.taskId ?? version}${why} released for practice, and never scored`);
  }
  if (picked.length < missing) {
    console.log(
      `practice is ${String(missing - picked.length)} short of ${values.practice}: a release takes whole families up to half of the ${String(pool.length)} held out, so that a comparison has tasks to score`,
    );
  }

  refuseInfeasible(packages, events, { taskIds: infeasible, note: values.note, record });
  const sets = taskSets(events);
  console.log(`${String(sets.held.length)} held out, ${String(sets.released.length)} released for practice`);
  const scored = Math.min(target, poolOf(events).frontier.length);
  for (const line of sizeLines(scored, Number(values.level))) {
    console.log(line);
  }
  return 0;
}

if (import.meta.main) runtimeProcess.exitCode = await prepareCommand(Bun.argv.slice(2));
