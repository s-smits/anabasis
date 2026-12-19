import { aloneOf, climbReportData, epochsOf, starterIn } from "#src/campaign/climb.ts";
import type { ControlReading, Epoch, FalsePromotion, StarterRead } from "#src/campaign/climb.ts";
import { UNSETTLED } from "#src/campaign/comparison.ts";
import { campaignOf, type CampaignStep } from "#src/campaign/summary.ts";
import { short } from "#src/campaign/move.ts";
import { type Called, calledBy, namesOf } from "#src/campaign/names.ts";
import { copyHarness } from "#src/builder/store.ts";
import { harnessesOf } from "../runs/registry.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { frozenChecker, unadmitted } from "#src/kernel/acceptance.ts";
import { spreadApart, upperBound } from "#src/kernel/compare.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import { LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { comparisonsOf } from "#src/campaign/state.ts";
import {
  type ComparisonReport,
  effectiveEndedOf,
  lastReports,
  pairsReported,
  promoted,
} from "#src/kernel/reports.ts";
import { billedAll, billedBetween, billedParts, costLine, spendOf } from "#src/kernel/meter.ts";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { join, resolve } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { plural, tallyText } from "#src/meta/text.ts";
import { BARE_HARNESS_DIGEST, openHarness } from "#src/harness/open.ts";
import {
  campaignLog,
  openCampaign,
  PACK_OPTIONS,
  packNamed,
  PROMOTED,
  recordedSetting,
  resolveCheckpoint,
  SETTING_OPTIONS,
  settingNamed,
} from "./campaign.ts";
import { type Campaign, type Seated, solved } from "./round.ts";

type Compared = Extract<CampaignStep, { step: "comparison" }>;

const OPTIONS = {
  ...PACK_OPTIONS,
  to: { type: "string" },
  harness: { type: "string" },
  solve: { type: "string" },
  ...SETTING_OPTIONS,
} as const;

const ATTEMPT = "promotion attempt";
const MILESTONE = { promotions: 6 } as const;

function percent(chance: number): string {
  if (chance === 0) return "0%";
  if (chance < 0.001) return "under 0.1%";
  return chance < 0.1 ? `${(100 * chance).toFixed(1)}%` : `${String(Math.round(100 * chance))}%`;
}

function starterClause(
  { reference, starter_tally: tally, confirmed, incumbentOnly }: Epoch,
  starter?: StarterRead,
): string {
  if (reference === "starter") return "";
  if (incumbentOnly === true) return ", incumbent comparison";
  if (tally === null) return ", waiting for Starter Pack check";
  const step = confirmed === true ? "confirmed against Starter Pack" : "no step";
  const afterWriters = new Set(
    starter?.rows.filter(({ cohort }) => cohort === "post-promotion").map(({ writer }) => writer),
  ).size;
  const pooled = `, vs Starter Pack ${tallyText(tally)} (${step})`;
  if (starter === undefined) return pooled;
  const unseenClause = `, on unseen tasks ${tallyText(starter.unseenTasks.tally)} (${starter.unseenTasks.outcome})`;
  if (afterWriters === 0) return `${pooled}${unseenClause}`;
  const { whole, validity, rest } = starter.cohorts["post-promotion"];
  return `${pooled}, including ${tallyText(whole)} (validity differed ${tallyText(validity)}; validity tied ${tallyText(rest)}) on fresh post-promotion tasks from ${plural(afterWriters, "Examiner session")} (${starter.after})${unseenClause}`;
}

function controlsClause(risk: FalsePromotion): string {
  const comparisons =
    risk.controls === 0
      ? "no powered A/A control"
      : `${String(risk.errors)} of ${plural(risk.controls, "powered A/A control")} triggered a false positive (${String(risk.either)} two-sided)`;
  const tied =
    risk.tied === 0 ? "" : `, ${String(risk.tied)} of them tied on every task (zero reference variance)`;
  const incapable =
    risk.incapable === 0 ? "" : `, plus ${String(risk.incapable)} underpowered at alpha${tied}`;
  return `${comparisons}${incapable}`;
}

export function epochLine(epoch: Epoch, called: Called = short, reads: readonly StarterRead[] = []): string {
  const reference = epoch.reference === "starter" ? "starter" : called(epoch.reference);
  const readings = epoch.comparisons.map(({ id, reading }) => `${id} ${reading}`).join(", ") || "none";
  const rung = epoch.nth === 1 ? "as setup (epoch 0)" : `as rung ${String(epoch.nth - 1)} of the climb`;
  const end = epoch.promoted === null ? "open" : `promoted ${called(epoch.promoted)} ${rung}`;
  const risk = epoch.falsePromotion;
  return `epoch ${String(epoch.nth)}: reference ${reference}; ${String(epoch.tasks.length)} tasks admitted; ${plural(epoch.sessions, "Builder session")}; comparisons ${readings}${starterClause(
    epoch,
    reads.find(({ session }) => session === epoch.starter_read),
  )}; ${plural(risk.attempts, ATTEMPT)} under this reference, estimated false-promotion risk ${percent(risk.union)}; ${controlsClause(risk)}; ${end}`;
}

export function riskLines(events: readonly LogEvent[]): string[] {
  const epochs = epochsOf(events);
  const total = Math.min(
    1,
    epochs.reduce((sum, { falsePromotion }) => sum + falsePromotion.union, 0),
  );
  return [
    ...epochs.map(
      ({ nth, falsePromotion: risk }) =>
        `- Epoch ${String(nth)}: ${plural(risk.attempts, ATTEMPT)}, estimated false-promotion risk ${percent(risk.union)}; ${controlsClause(risk)}.`,
    ),
    `Campaign-wide estimated false-promotion risk across all epochs: ${percent(total)} (sum of per-epoch estimates capped at 100%, assuming no independence between attempts; an estimate rather than a formal bound).`,
    "The permutation test assumes each untied task is equally likely to favour either arm under the null; solver drift can violate exchangeability. A/A controls provide an empirical check: each false positive signals excess variance or solver drift, although a single event does not establish miscalibration. With 0 false positives in n independent comparisons sharing a common rate, the approximate 95% upper confidence limit is 3/n (the log does not establish those assumptions). These estimates cover recorded attempts only; additional attempts increase cumulative risk.",
  ];
}

export function promotionCosts(events: readonly LogEvent[]): ReadonlyMap<string, string> {
  return new Map(
    epochsOf(events).flatMap((epoch) =>
      epoch.promoted === null || epoch.to === null
        ? []
        : [
            [
              epoch.promoted,
              `cost: ${plural(epoch.falsePromotion.attempts, ATTEMPT)} this epoch, across ${plural(epoch.sessions, "Builder session")} and $${billedBetween(events, epoch.from, epoch.to).toFixed(2)} billed`,
            ] as const,
          ],
    ),
  );
}

function controlCounts(controls: readonly ControlReading[]): string {
  const able = controls.filter((control) => control.able).length;
  const steps = controls.filter(({ step }) => step).length;
  const either = controls.filter((control) => control.either).length;
  return `${plural(able, "powered A/A control")}: ${String(steps)} one-sided (95% bound ${percent(upperBound(steps, able))}), ${String(either)} two-sided false positives`;
}

function repeatLine(events: readonly LogEvent[], reports: readonly ComparisonReport[]): string {
  const allSame = (values: readonly boolean[]) => new Set(values).size <= 1;
  const uniform = reports.flatMap((report) => {
    const pairs = pairsReported(events, report);
    if (pairs.length === 0 || !pairs.every((pair) => allSame(pair.old) && allSame(pair.fresh))) return [];
    return [
      {
        session: report.session,
        measured: pairs.every((pair) => !spreadApart(pair, "old") && !spreadApart(pair, "fresh")),
      },
    ];
  });
  const fully = uniform.filter(({ measured }) => measured).map(({ session }) => session);
  const named = fully.length === 0 ? "" : ` (${fully.join(", ")}, zero split-arm variance on either arm)`;
  return `- Rollout consistency: in ${plural(uniform.length, "comparison")} both arms had uniform validity across all rollouts per task, and in ${String(fully.length)} uniform objective scores as well${named}. Observational only.`;
}

export function barLines(events: readonly LogEvent[], climb = climbReportData(events)): string[] {
  const { reports, splits, controls, epochs, reads } = climb;
  const climbed = epochs.filter(({ nth, reverted }) => nth > 1 && reverted !== true);
  const reverts = epochs.filter(({ reverted }) => reverted === true).length;
  const confirmed = climbed.filter((epoch) => epoch.confirmed === true);
  const unread = climbed.filter(({ starter_tally: tally }) => tally === null).length;
  const confirmedSessions = new Set(confirmed.map((epoch) => epoch.starter_read));
  const confirmedReads = reads.filter(({ session }) => confirmedSessions.has(session));
  const tied = controls.filter((control) => control.tied).length;
  const fallbacks = new Set(splits.bySession.values());
  const substituted = controls.filter((control) => fallbacks.has(control)).length;
  const splitsRead = [...splits.bySession.values()];
  const judgedNote =
    splits.judgedCount === 0
      ? ""
      : `${plural(splits.judgedCount, "judged starter comparison")} excluded (no starter split-arm judge votes)`;
  const starterNoise =
    splitsRead.length === 0
      ? `- Baseline A/A control: ${judgedNote || "no split-arm starter comparison recorded yet"}. Observational only.`
      : `- Baseline A/A control: ${plural(splitsRead.length, "split-arm starter comparison")}, ${controlCounts(splitsRead)}, ${String(splitsRead.filter((control) => control.tied).length)} tied every task${judgedNote === "" ? "" : `; ${judgedNote}`}. Used by honesty where the reference A/A is unpowered; observational otherwise.`;
  return [
    epochs.some((epoch) => epoch.incumbentOnly === true)
      ? `- Climb: ${plural(climbed.length, "promotion")} against the incumbent. Independent transfer is unmeasured here.`
      : `- Climb: ${plural(climbed.length, "promotion")}${reverts === 0 ? "" : ` (${plural(reverts, "revert")})`}, ${String(confirmed.length)} confirmed (milestone: ${String(MILESTONE.promotions)})${confirmedReads.length === 0 ? "" : ` (${aloneOf(confirmedReads)})`}; ${String(climbed.length - confirmed.length - unread)} failed Starter Pack check, ${String(unread)} awaiting Starter Pack check.`,
    `- Honesty: ${plural(controls.length, "A/A control")}; ${controlCounts(controls)}${substituted === 0 ? "" : ` (${plural(substituted, "starter split-arm fallback")} where reference was unpowered)`}.${tied === 0 ? "" : ` ${String(tied)} of them tied every task (identical reference outcomes across rollouts, unpowered).`} Observational; the bar pools a release's.`,
    starterNoise,
    repeatLine(events, reports),
  ];
}

const row = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;

function comparisonRow(step: Compared, called: Called): string {
  const share = (counts: readonly number[] | undefined) =>
    counts === undefined
      ? ""
      : `${String(counts.reduce((sum, tasks, solves) => sum + tasks * solves, 0))} of ${String(counts.reduce((sum, tasks) => sum + tasks, 0) * (counts.length - 1))}`;
  const { tally } = step;
  return row([
    step.id,
    called(step.fresh),
    called(step.old),
    step.modelTurns === null ? "not limited" : String(step.modelTurns),
    step.reading ?? "not reported",
    tally === null ? "" : `${String(tally.wins)}-${String(tally.losses)}-${String(tally.ties)}`,
    share(step.valid?.fresh),
    share(step.valid?.old),
    step.billed.toFixed(2),
  ]);
}

function closingReport(name: string, events: readonly LogEvent[], handed: string, asked?: string): string {
  const { steps, supply } = campaignOf(events);
  const comparisons = steps.filter((step): step is Compared => step.step === "comparison");
  const ended = effectiveEndedOf(events);
  const opening = openingOf(events);
  const setting = recordedSetting(events);
  const reference = promoted(events) ?? BARE_HARNESS_DIGEST;
  const called = calledBy(namesOf(events));
  const ruled = { earned: 0, defect: 0, unclear: 0 };
  for (const { rulings } of comparisons) {
    ruled.earned += rulings["solver-fail"];
    ruled.defect += rulings["check-defect"];
    ruled.unclear += rulings.unclear;
  }
  const packets = lastReports(events, "all").map(({ data }) => data.settled);
  const settled = packets.map((each) => asRecord(each)).filter((each) => each !== null);
  const unsettled = packets.filter((each) => each === UNSETTLED).length;
  const passes = { comparisons: 0, read: 0, sound: 0, wrong: 0, unclear: 0 };
  for (const labels of settled.map((each) => Object.values(asRecord(each.passes) ?? {}))) {
    passes.comparisons += labels.length === 0 ? 0 : 1;
    for (const label of labels) {
      if (label === "sound" || label === "wrong" || label === "unclear") {
        passes[label] += 1;
        passes.read += 1;
      }
    }
  }
  const authored = unadmitted(events, []);
  const budget = opening?.budget ?? null;
  const current = reference === BARE_HARNESS_DIGEST ? "the Starter Built Harness" : called(reference);
  const selection =
    asked === undefined
      ? "the reference harness"
      : `the harness \`--harness ${asked}\` named${reference !== handed ? ", which is not the reference harness" : ""}`;
  return [
    `# ${name}: closing report`,
    ended === null
      ? `The campaign's log names no ending: its last event is \`${events.at(-1)?.kind ?? "none"}\`.`
      : `The campaign ended on its ${ended.ending}: ${ended.why}.`,
    `It hands over ${selection} as ${called(handed)} in \`harness/\`. The current reference is ${current}. A harness is named by a letter in the order the log first names it, the Starter A, with its digest's first eight characters beside it: a later letter is a later harness, not a better one.`,
    ...(isString(opening?.prompt)
      ? [`It opened from this prompt:\n\n> ${opening.prompt.replaceAll("\n", "\n> ")}`]
      : []),
    setting === null
      ? "No comparison began, so no setting is on record."
      : `Its setting: ${setting.solver === null ? "the stored cycle's solver" : `${setting.solver.model} at ${setting.solver.effort}`}, ${String(setting.minutes)} minutes a solve, ${setting.modelTurns === null ? "the solver's turns not limited" : `${plural(setting.modelTurns, "turn")} of the solver's own`}.`,
    "## Promotions",
    promotionLines(events, comparisons, called).join("\n") || "None.",
    "## Every comparison",
    [
      row([
        "id",
        "new",
        "against",
        "turns told",
        "reading",
        "won-lost-tied",
        "new valid",
        "reference valid",
        "billed $",
      ]),
      row(Array.from({ length: 9 }, () => "---")),
      ...comparisons.map((step) => comparisonRow(step, called)),
    ].join("\n"),
    "A reading is of one setting. Tallies under different limits, or against different harnesses, are not one series.",
    "## The campaign against its bars",
    barLines(events).join("\n"),
    "## The chance of a false promotion",
    riskLines(events).join("\n"),
    "## What was audited, and what was not",
    [
      `- The exam: its checker ${supply.faults === null ? "was never read" : `was read, with ${plural(supply.faults, "fault")} in its last reading`}, and ${frozenChecker(events) === null ? "nobody froze it" : "the operator froze it"}.`,
      ...(authored.length === 0
        ? []
        : [
            `- What decides a pass: ${plural(authored.length, "check")} of the checker's last reading ${authored.length === 1 ? "is" : "are"} decided by ${authored.length === 1 ? "its" : "their"} author's own computation and no installed instrument; the operator admitted ${String(authored.length - unadmitted(events).length)}. Such a check agrees with its author by construction: nothing outside the exam confirms what it lets pass.`,
          ]),
      `- Rejected answers: the Auditor ruled ${String(ruled.earned)} solver-fail, ${String(ruled.defect)} check-bug, and ${String(ruled.unclear)} unclear. Auditor rulings are model judgements and are not compared against human labels here.`,
      `- A person's labels settled ${plural(settled.length, "comparison")}, and ${plural(unsettled, "comparison")} ${unsettled === 1 ? "is" : "are"} unsettled: ${unsettled === 1 ? "its packet waits" : "their packets wait"} for a person (settle.ts), and no promotion waited for one.`,
      passes.comparisons === 0
        ? "- No answer that passed was read by anyone: a pass is the checks' word alone."
        : `- Answers that passed: a person read ${String(passes.read)} in ${plural(passes.comparisons, "comparison")}, drawn uniformly by each comparison's id: ${String(passes.sound)} sound, ${String(passes.wrong)} wrong, ${String(passes.unclear)} unclear. A wrong pass is a check's fault, and its side's fail once settled.`,
    ].join("\n"),
    "## Work and spend",
    `${plural(steps.filter((step) => step.step === "builder").length, "Builder session")}, ${plural(steps.filter((step) => step.step === "examiner").length, "Examiner session")} and ${plural(comparisons.length, "comparison")}. Calculated spend $${billedAll(events).toFixed(2)}${budget === null ? "" : ` of a total of $${String(budget.dollars)}`}; ${costLine(events)}.`,
    economyLines(events, steps).join("\n"),
    "",
  ].join("\n\n");
}

export function validityOf(
  steps: readonly {
    readonly step?: string;
    readonly fresh?: string;
    readonly reading?: string | null;
    readonly valid?: { readonly old: readonly number[] } | null;
    readonly points?: { readonly validity: number } | null;
  }[],
  events: readonly LogEvent[],
) {
  const shares = steps.flatMap(({ valid }) => (valid === null || valid === undefined ? [] : [valid.old]));
  const scored = shares.reduce((sum, old) => sum + old.reduce((a, b) => a + b, 0), 0);
  const starter = starterIn(events);
  const stepped = steps.flatMap(({ fresh, reading, points }) =>
    reading === "step" && fresh !== starter && points !== null && points !== undefined ? [points] : [],
  );
  return {
    scored,
    room: scored - shares.reduce((sum, old) => sum + (old.at(-1) ?? 0), 0),
    onValidity: stepped.filter(({ validity }) => validity > 0).length,
    stepped: stepped.length,
  };
}

function economyLines(events: readonly LogEvent[], steps: readonly CampaignStep[]): string[] {
  const per = (dollars: number, count: number, what: string) =>
    count > 0 ? `$${(dollars / count).toFixed(2)} a ${what} (${String(count)})` : `no ${what}`;
  const held = steps.reduce((sum, step) => sum + (step.step === "examiner" ? step.held : 0), 0);
  const [, examined = 0] = spendOf(events).find(([role]) => role === "examiner") ?? [];
  const all = comparisonsOf(events);
  const reported = all.filter(({ report }) => report !== null);
  const compared = reported.reduce((sum, { id }) => sum + billedParts(events, id).comparison, 0);
  const scored = reported.reduce(
    (sum, { report }) => sum + (Array.isArray(report?.versions) ? report.versions.length : 0),
    0,
  );
  const promotions = events.filter(({ kind }) => kind === "harness.promoted").length;
  const hours = (Date.parse(events.at(-1)?.at ?? "") - Date.parse(events[0]?.at ?? "")) / 3_600_000;
  const spent = billedAll(events);
  const { onValidity, stepped } = validityOf(steps, events);
  const carried =
    stepped === 0
      ? ""
      : ` ${String(onValidity)} of the ${plural(stepped, "step")} read won points by validity, and the rest by the objective.`;
  return [
    promotions > 0
      ? `- The climb: calculated $${(spent / promotions).toFixed(2)} and ${(hours / promotions).toFixed(1)} hours a promotion (${String(promotions)}).${carried}`
      : `- The climb: no promotion over calculated $${spent.toFixed(2)} and ${hours.toFixed(1)} hours.`,
    `- The Examiner: calculated ${per(examined, held, "task held out")}.`,
    `- Comparisons: calculated ${per(compared, scored, "task scored")}; ${String(reported.length)} of the ${plural(all.length, "comparison")} that began reported.`,
  ];
}

function promotionLines(
  events: readonly LogEvent[],
  comparisons: readonly Compared[],
  called: Called,
): string[] {
  const imported = new Map(
    events.flatMap(({ kind, data }) =>
      kind === "harness.imported" && isString(data.harness) && isString(data.from)
        ? [[data.harness, data.from]]
        : [],
    ),
  );
  const costs = promotionCosts(events);
  return events
    .filter(({ kind }) => kind === "harness.promoted")
    .flatMap(({ at, data }, nth) => {
      if (!isString(data.harness)) return [];
      const cost = costs.get(data.harness);
      const rung = nth === 0 ? "set-up (epoch 0)" : `rung ${String(nth)} of the climb`;
      const from = imported.get(data.harness);
      const origin =
        from === undefined ? "" : `. Imported from ${from}, built by no session of this campaign`;
      const stepped = comparisons.filter((each) => each.fresh === data.harness && each.reading === "step");
      const last = comparisons.findLast(
        (each): each is Compared & { readonly tally: NonNullable<Compared["tally"]> } =>
          each.fresh === data.harness && each.old === data.from && each.tally !== null,
      );
      const held =
        last === undefined
          ? ". No comparison of it tallied a task"
          : `. In ${last.id} it won ${String(last.tally.wins)}, lost ${String(last.tally.losses)} and tied ${String(last.tally.ties)}${last.points === null ? "" : `, the score giving it ${String(last.points.validity)} points by validity and ${String(last.points.objective)} by the objective`}`;
      return [
        `- ${at.slice(0, 10)}: harness ${called(data.harness)}, ${rung}, decided by ${stepped.map((each) => each.id).join(" and ") || "no recorded comparison"}${held}${isString(data.despite) ? `. Promoted manually by operator override: ${data.despite}` : ""}${origin}${cost === undefined ? "" : `. ${cost}`}`,
      ];
    });
}

function rulesOf({ contract }: Pick<Campaign, "contract">): string {
  return [
    "# Public rules",
    `Scope: ${contract.scope}`,
    ...(contract.conventions === "" ? [] : [`Conventions: ${contract.conventions}`]),
    contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n"),
    contract.answerFormat === undefined
      ? "Solvers work directly in their working directory and submit created or modified workspace files."
      : `An answer is one JSON value that follows this schema:\n\n\`\`\`json\n${capturedJsonStringify(contract.answerFormat, null, 2)}\n\`\`\``,
    "",
  ].join("\n\n");
}

export async function runClose(input: {
  readonly campaign: Campaign;
  readonly name: string;
  readonly to: string;
  readonly harness?: string | undefined;
  readonly solve?: string | undefined;
  readonly trialLog?: string | undefined;
  readonly seated?: Seated;
}) {
  const { campaign, name, seated = solved } = input;
  const to = resolve(input.to);
  if (containsPath(to, campaign.repo) && !containsPath(to, harnessesOf(campaign.repo))) {
    throw new Error(
      `--to ${to} lies inside the repository, which holds the campaign's logs: a handover leaves it, or goes under ${harnessesOf(campaign.repo)}`,
    );
  }
  const before = existsSync(to) ? readdirSync(to) : [];
  if (before.some((one) => !["harness", "RULES.md", "REPORT.md"].includes(one))) {
    throw new Error(
      `--to ${to} holds something besides a handover: a handover is written to a folder of its own`,
    );
  }
  const kept = await resolveCheckpoint(campaign, "--harness", input.harness ?? PROMOTED);
  for (const one of before) rmSync(join(to, one), { recursive: true, force: true });
  const harness = join(to, "harness");
  const events = read(campaign.log);
  mkdirSync(to, { recursive: true });
  try {
    const shared = containsPath(to, harnessesOf(campaign.repo));
    copyHarness(kept.dir, harness, shared ? harnessesOf(campaign.repo, ".trees", name) : undefined);
    const opened = await openHarness(harness);
    if (opened.digest !== kept.digest) {
      throw new Error(
        `${harness} opens as harness ${short(opened.digest)}, and the campaign keeps ${short(kept.digest)}: the copy is not the harness, and is not handed over as it`,
      );
    }
    writeFileSync(join(to, "RULES.md"), rulesOf(campaign));
    writeFileSync(join(to, "REPORT.md"), closingReport(name, events, kept.digest, input.harness));
  } catch (error) {
    for (const entry of readdirSync(to)) rmSync(join(to, entry), { recursive: true, force: true });
    throw error;
  }
  console.log(`handed over harness ${short(kept.digest)} with its report: ${to}`);
  if (input.solve === undefined) return { to, harness: kept.digest, solved: null };
  const tasks = [...writtenTasks(events), ...campaign.tasks];
  const asked = input.solve.split(",").map((id) => {
    const task = tasks.find(({ taskId }) => taskId === id);
    if (task === undefined) throw new Error(`--solve ${id}: the campaign holds no task by that id`);
    return task;
  });
  const trialLog = input.trialLog ?? join(campaignLog(name), "..", "handover", LOG_FILE);
  mkdirSync(join(trialLog, ".."), { recursive: true });
  const { solve } = seated(campaign, { builder: undefined, reference: PROMOTED });
  const outcomes: string[] = [];
  for (const task of asked) {
    const { ending } = await solve(campaign.pack(task), { dir: harness, digest: kept.digest }, undefined);
    outcomes.push(ending.outcome);
    console.log(
      `solved task ${task.taskId} under harness ${short(kept.digest)} from ${harness}: ${ending.outcome}${"kind" in ending ? ` (${ending.kind})` : ""}, recorded in ${trialLog}`,
    );
  }
  return { to, harness: kept.digest, solved: outcomes };
}

export async function closeCommand(args: readonly string[], seated: Seated = solved) {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  if (values.to === undefined) throw new Error("name --to, the folder the handover is written to");
  const pack = packNamed(values, " and --to");
  const trialLog = join(campaignLog(pack.name), "..", "handover", LOG_FILE);
  const trial = values.solve === undefined ? {} : { trial: trialLog, ...settingNamed(values) };
  return runClose({
    campaign: await openCampaign({ ...pack, ...trial }),
    name: pack.name,
    to: values.to,
    harness: values.harness,
    solve: values.solve,
    trialLog,
    seated,
  });
}

if (import.meta.main) {
  await closeCommand(Bun.argv.slice(2));
  runtimeProcess.exit(0);
}
