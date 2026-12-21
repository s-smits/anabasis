import { climbReportData } from "#src/campaign/climb.ts";
import {
  compared,
  executedTasks,
  fixedIn,
  NO_LABELS,
  reported,
  startOf,
  UNSETTLED,
  wrongAsFailed,
} from "#src/campaign/comparison.ts";
import { type Opening, openingOf } from "#src/campaign/opening.ts";
import { unaudited } from "#src/campaign/scheduler.ts";
import { admittedExtensions } from "#src/examiner/draft.ts";
import { checkerDigest, frozenChecker, unadmitted } from "#src/kernel/acceptance.ts";
import { CALL_KINDS, eventsOf, LOG_FILE, type LogEvent, readLog } from "#src/kernel/log.ts";
import { freshIncumbent, lastReports } from "#src/kernel/reports.ts";
import { effectiveRulings, ranUnder } from "#src/kernel/solves.ts";
import { modelService, sameServedModel } from "#src/kernel/trace.ts";
import { existsSync, realpathSync } from "#src/meta/filesystem.ts";
import { asArray, asStrings, isBoolean, isString, keysIf } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/digest.ts";
import { plural } from "#src/meta/text.ts";
import { parseReceiptTimestamp, receipts } from "../runs/receipt.ts";
import { domainOf, SEED_FILE } from "../runs/registry.ts";
import { short } from "./gate.ts";

const RECOMMENDED_FAMILIES = ["claude", "openai-codex"] as const;
const DOMAINS = 2;
const MEASURED_STARTS = [
  "draft.started",
  "exam.started",
  "build.started",
  "comparison.started",
  "solve.started",
] as const;
const seatsOf = ({ seats, solver }: Opening) => [seats.builder, seats.examiner, seats.reviewer, solver];

function observedModelMismatch(events: readonly LogEvent[], solverModel: string): string | null {
  const degraded = modelService(events).rows.find(({ served }) => served !== "<synthetic>");
  if (degraded !== undefined)
    return `observed responseModel ${degraded.served} differs from requested ${degraded.asked} on ${degraded.seat}.turn`;
  const solveModel = new Map(ranUnder(events).map(({ id, under }) => [id, under.model] as const));
  const errorModels = new Set(
    eventsOf(events, "solve.turn").flatMap(({ event: { data } }) =>
      data.stopReason === "error" && isString(data.solve) && isString(data.responseModel)
        ? [`${data.solve}\u0000${data.responseModel}`]
        : [],
    ),
  );
  for (const { event } of eventsOf(events, "solve.finished")) {
    const { solve, responseModels } = event.data;
    if (!isString(solve) || !Array.isArray(responseModels)) continue;
    const asked = solveModel.get(solve) ?? solverModel;
    const wanted = asked.slice(asked.indexOf("/") + 1);
    const bad = responseModels.find(
      (m) =>
        isString(m) &&
        m !== "" &&
        m !== "<synthetic>" &&
        !errorModels.has(`${solve}\u0000${m}`) &&
        !sameServedModel(m, wanted),
    );
    if (isString(bad))
      return `observed responseModel ${bad} differs from requested ${asked} on solve.finished`;
  }
  return null;
}

function familyOf(events: readonly LogEvent[], opening: Opening) {
  const seats = seatsOf(opening).filter((seat) => seat !== null);
  if (seats.length < 4) return { reason: "missing seat record(s) in campaign.opened" };
  const opened = eventsOf(events, "campaign.opened").flatMap(({ index }) => {
    const one = openingOf(events, index);
    return one === null ? [] : [seatsOf(one)];
  });
  const ran = [
    ...new Set([
      ...opened.flat().flatMap((s) => s?.model ?? []),
      ...events.flatMap(({ data }) => (isString(data.model) ? [data.model] : [])),
    ]),
  ];
  const [family = "?", ...others] = [...new Set(ran.map((m) => m.split("/")[0] ?? m))];
  const error =
    new Set(opened.map((one) => JSON.stringify(one[3]))).size > 1
      ? "the solver changed between openings; a proof speaks for one solver"
      : others.length > 0
        ? `mixed model providers (${[family, ...others].join(", ")}); each proof runs one family`
        : family === "faux"
          ? "synthetic faux provider cannot verify a live run"
          : observedModelMismatch(events, opening.solver?.model ?? "");
  if (error !== null) return { reason: error };
  const efforts = seats.map((_, i) =>
    [...new Set(opened.flatMap((one) => one[i]?.effort ?? []))].join(" then "),
  );
  return { family, model: ran.join(", "), efforts: efforts.join("/") };
}

function examFault(events: readonly LogEvent[]): string | null {
  const checker = frozenChecker(events);
  if (checker === null) return "exam checker was never frozen";
  const at = eventsOf(events, "contract.frozen").at(-1)?.index ?? -1;
  const { faults, despite, admitted } = events[at]?.data ?? {};
  if (faults !== undefined || despite !== undefined) return "contract was frozen despite faults";
  const later = eventsOf(events, "checker.read").flatMap(({ index, event: { data } }) =>
    index >= at ? [data.faults] : [],
  );
  if (later.length > 0) return "the frozen exam read faulty later";
  const unsound = unaudited(events, checkerDigest(checker), true);
  if (unsound !== null) return unsound;
  const [before, kept] = [events.slice(0, at), asArray(admitted)];
  const bad = [...unadmitted(before, kept, "author"), ...unadmitted(before, kept, "judge")];
  return bad.length > 0
    ? `unadmitted instrument(s): ${bad.join(", ")}`
    : admittedExtensions(events, checker, at).fault;
}

function reread(events: readonly LogEvent[]): readonly LogEvent[] {
  const taskOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.task] as const));
  const defective = new Set(
    [...effectiveRulings(events)].flatMap(([solve, ruling]) =>
      ruling === "check-defect" ? [taskOf.get(solve)] : [],
    ),
  );
  return [
    ...events,
    ...lastReports(events).flatMap(({ session, data }) => {
      const [fixed, report] = [fixedIn(events, session), reported(events, session)];
      if (fixed === null || !report?.scored) return [];
      const own =
        report.settled === null || report.settled === UNSETTLED
          ? { events, labels: NO_LABELS }
          : wrongAsFailed(events, new Map(Object.entries(report.settled.labels)), report.settled.passes);
      const tasks = executedTasks(startOf(events, session), data).filter((task) => !defective.has(task));
      const { reading, versions, scored, noise } = compared(own.events, { ...fixed, tasks }, own.labels);
      return [
        {
          at: "",
          kind: "comparison.reported",
          data: { ...data, ...keysIf(data.reading === "step", () => ({ reading })), versions, scored, noise },
        },
      ] as const;
    }),
  ];
}

export function inspectRunIntegrity(path: string, headSha: string) {
  const fail = (why: string) => ({ reason: `${path}: ${why}` });
  const rawLog = path.endsWith(LOG_FILE) ? path : join(path, LOG_FILE);
  const [canonDir, canonLog] = [realpathSync(dirname(rawLog)), realpathSync(rawLog)];
  if (dirname(canonLog) !== canonDir) return fail(`${LOG_FILE} resolves outside its run directory`);
  const log = join(canonDir, basename(canonLog));
  if (existsSync(join(canonDir, SEED_FILE)))
    return fail(`seeded run (${SEED_FILE} present); release proofs require fresh runs`);
  const launches = receipts(log);
  const runs = launches.flatMap(({ session, at }) => {
    const nth = /^run-(\d+)$/u.exec(session)?.[1];
    return nth === undefined ? [] : [{ nth: Number(nth), at }];
  });
  const commits = [...new Set(launches.map(({ commit }) => commit))].filter((one) => one !== headSha);
  const receiptFault =
    runs.length === 0 || runs.some(({ nth }, i) => nth !== i + 1)
      ? "launch-run receipts must form a complete sequence starting at run-1"
      : launches.some(({ dirty }) => !isBoolean(dirty) || dirty)
        ? "launch receipt recorded uncommitted changes or omitted dirty: false"
        : commits.length > 0
          ? `launch commits are not stack top ${short(headSha)}: ${commits.join(", ")}`
          : null;
  if (receiptFault !== null) return fail(receiptFault);
  const { events, torn } = readLog(log, CALL_KINDS);
  if (torn) return fail(`${LOG_FILE} has a torn trailing line`);
  const when = (at: unknown) => parseReceiptTimestamp(at) ?? Number.NaN;
  if (!(when(runs[0]?.at) <= when(eventsOf(events, MEASURED_STARTS)[0]?.event.at)))
    return fail(`launch-run-1.json post-dates or cannot verify the first measured event in ${LOG_FILE}`);
  const opening = openingOf(events);
  if (opening === null) return fail("missing campaign.opened record");
  const seated = familyOf(events, opening);
  if ("reason" in seated) return fail(seated.reason);
  const [unsound, reverts] = [examFault(events), eventsOf(events, "harness.reverted").length];
  if (unsound !== null) return fail(unsound);
  if (reverts > 0) return fail(`recorded ${plural(reverts, "revert")}`);
  const { reports, controls, reads } = climbReportData(reread(events));
  const needsAA =
    eventsOf(events, "harness.promoted").length > 0 ||
    reports.some(({ data }) => data.reading !== "not-scored" && data.screened !== true);
  if (needsAA && !controls.some((o) => o.able)) return fail("no powered A/A control recorded");
  const aaSteps = controls.filter((o) => o.step).length;
  return aaSteps > 0
    ? fail(`recorded ${plural(aaSteps, "A/A false step")}`)
    : { log, events, opening, ...seated, reports, controls, reads };
}

function summarizeProof(
  checked: Exclude<ReturnType<typeof inspectRunIntegrity>, { readonly reason: string }>,
  headSha: string,
) {
  const { log, events, opening, family, model, efforts, reports, reads } = checked;
  const [steps, promotions, fresh] = [
    reports.filter(({ data }) => data.reading === "step"),
    eventsOf(events, "harness.promoted"),
    freshIncumbent(events),
  ];
  const [startedAt, checkpoints, proposedAt] = [
    new Map(
      eventsOf(events, "comparison.started").flatMap(({ index, event }) =>
        isString(event.data.session) ? [[event.data.session, index] as const] : [],
      ),
    ),
    eventsOf(events, "build.checkpoint"),
    new Map<string, number>(),
  ];
  for (const { index, event } of eventsOf(events, "task.proposed")) {
    if (isString(event.data.version) && !proposedAt.has(event.data.version))
      proposedAt.set(event.data.version, index);
  }
  const stepped = new Set(
    promotions.flatMap(({ index, event: { data } }, nth) => {
      const prevPromoAt = promotions[nth - 1]?.index ?? -1;
      const matched =
        data.despite === undefined &&
        steps.some(({ index: at, session, data: { fresh: f, old, screened, capped, versions } }) => {
          if (
            at <= prevPromoAt ||
            at >= index ||
            f !== data.harness ||
            old !== data.from ||
            screened === true
          )
            return false;
          if (!fresh) return true;
          if (capped === true) return false;
          const compStart = startedAt.get(session) ?? -1;
          const ckptAt =
            checkpoints.findLast(
              ({ index: i, event }) => i > prevPromoAt && i < compStart && event.data.harness === f,
            )?.index ?? -1;
          const scored = asStrings(versions);
          return (
            ckptAt !== -1 && scored.length > 0 && scored.every((v) => (proposedAt.get(v) ?? -1) > ckptAt)
          );
        });
      return matched ? [index] : [];
    }),
  );
  const confirmed = fresh
    ? stepped.size
    : reads.filter((o) => o.confirmed && o.after === "gain" && stepped.has(o.promotedAt)).length;
  const [opened, project] = [
    eventsOf(events, "campaign.opened")[0]?.event,
    opening.project ?? basename(dirname(log)),
  ];
  return {
    family,
    confirmed,
    events: events.length,
    key: opened === undefined ? log : hashJsonValue({ at: opened.at, data: opened.data }),
    promptDomain: (opening.prompt ?? project).trim().replaceAll(/\s+/gu, " "),
    projectDomain: domainOf(project),
    summary: `${family} (${model} ${efforts}): ${plural(confirmed, fresh ? "fresh promotion" : "confirmed promotion")} at ${short(headSha)}`,
  };
}

type ProofSummary = ReturnType<typeof summarizeProof>;

function proofNotesFor(
  valid: readonly ProofSummary[],
  bar: { readonly blocking: boolean; readonly minConfirmed: number },
  { tag, headSha }: { readonly tag: string; readonly headSha: string },
): string[] {
  const [notes, head, min]: [string[], string, string] = [[], short(headSha), String(bar.minConfirmed)];
  const scope = `with >= ${min} confirmed promotions in a single campaign`;
  const sharedDomains = (groups: readonly (readonly ProofSummary[])[]) => {
    const key = ({ promptDomain, projectDomain }: ProofSummary) => `${promptDomain}\0${projectDomain}`;
    const [first = [], ...rest] = groups;
    const otherSets = rest.map((g) => new Set(g.map(key)));
    const shared = first.filter((o) => otherSets.every((s) => s.has(key(o))));
    return Math.min(
      new Set(shared.map((o) => o.promptDomain)).size,
      new Set(shared.map((o) => o.projectDomain)).size,
    );
  };
  const byFamily = RECOMMENDED_FAMILIES.map((f) => [f, valid.filter((o) => o.family === f)] as const);
  for (const [family, own] of byFamily) {
    if (own.length === 0) {
      notes.push(
        `missing fresh ${family} proof at ${head} (${bar.blocking ? "requires" : "recommended"} >= ${plural(bar.minConfirmed, "confirmed promotion")}${bar.blocking ? ` in a single campaign across >= ${String(DOMAINS)} domains` : ""})`,
      );
    } else if (!bar.blocking) {
      const total = own.reduce((sum, o) => sum + o.confirmed, 0);
      if (total < bar.minConfirmed)
        notes.push(`${family} proof reached ${String(total)}/${min} confirmed promotions at ${head}`);
    } else {
      const qual = own.filter((o) => o.confirmed >= bar.minConfirmed);
      const covered = qual.length === 0 ? 0 : sharedDomains([qual]);
      if (qual.length === 0)
        notes.push(
          `${family} proof reached at most ${String(Math.max(0, ...own.map((o) => o.confirmed)))}/${min} confirmed promotions in a single campaign at ${head}`,
        );
      else if (covered < DOMAINS)
        notes.push(
          `${family} proofs cover ${plural(covered, "domain")} ${scope}; ${tag} requires >= ${String(DOMAINS)}`,
        );
    }
  }
  if (bar.blocking && notes.length === 0) {
    const shared = sharedDomains(
      byFamily.map(([, own]) => own.filter((o) => o.confirmed >= bar.minConfirmed)),
    );
    if (shared < DOMAINS)
      notes.push(
        `proofs share ${plural(shared, "domain")} across ${RECOMMENDED_FAMILIES.join(" + ")} ${scope}; ${tag} requires >= ${String(DOMAINS)} common domains`,
      );
  }
  return notes;
}

export function checkReleaseProofs(input: {
  readonly tag: string;
  readonly headSha: string;
  readonly proofs: readonly string[];
  readonly waiveProof?: string | null;
}) {
  const notes: string[] = [];
  const [, maj = "0", , pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(input.tag) ?? [];
  const bar = { blocking: Number(maj) >= 1, minConfirmed: Number(maj) >= 1 || Number(pat) === 0 ? 2 : 1 };
  const byKey = new Map<string, ProofSummary>();
  for (const path of input.proofs) {
    try {
      const checked = inspectRunIntegrity(path, input.headSha);
      if ("reason" in checked) notes.push(checked.reason);
      else {
        const proof = summarizeProof(checked, input.headSha);
        if ((byKey.get(proof.key)?.events ?? -1) < proof.events) byKey.set(proof.key, proof);
      }
    } catch (error) {
      notes.push(`${path}: malformed proof data (${errorMessage(error)})`);
    }
  }
  const valid = [...byKey.values()];
  notes.push(...proofNotesFor(valid, bar, input));
  const waive = input.waiveProof?.trim() ?? "";
  const [waived, verified, met] = [waive !== "", valid.map((o) => o.summary), notes.length === 0];
  const [blocking, fams] = [bar.blocking && !met && !waived, RECOMMENDED_FAMILIES.join(" + ")];
  const header = !bar.blocking
    ? `release proof advisory for ${input.tag}: recommended bar ${met ? `met (${fams}, >= ${String(bar.minConfirmed)} confirmed/family)` : "not met (advisory only)"}:`
    : `release proof gate for ${input.tag}: ${met ? `4-cell single-campaign bar met (${fams} x >= ${String(DOMAINS)} domains, >= ${String(bar.minConfirmed)} confirmed/campaign, 0 reverts)` : waived ? `4-cell bar not met, waived via --waive-proof (${waive})` : "4-cell single-campaign bar not met (blocking; pass --proof or --waive-proof <reason>)"}:`;
  const spread =
    bar.minConfirmed >= 2
      ? [
          "  operator check (AGENTS.md §11): verify a reported factor moved past inter-run spread before tagging a minor/major release",
        ]
      : [];
  const lines = met
    ? [header, ...verified.map((s) => `  ${s}`), ...spread]
    : [header, ...verified.map((s) => `  verified: ${s}`), ...notes.map((n) => `  note: ${n}`)];
  return { met, blocking, waived, lines, verified, notes };
}
