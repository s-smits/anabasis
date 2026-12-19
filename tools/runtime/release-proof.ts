import { climbReportData } from "../../src/campaign/climb.ts";
import {
  compared,
  executedTasks,
  fixedIn,
  NO_LABELS,
  reported,
  startOf,
  UNSETTLED,
  wrongAsFailed,
} from "../../src/campaign/comparison.ts";
import { type Opening, openingOf } from "../../src/campaign/opening.ts";
import { unaudited } from "../../src/campaign/scheduler.ts";
import { checkerDigest, frozenChecker, unadmitted } from "../../src/kernel/acceptance.ts";
import { eventsOf, LOG_FILE, type LogEvent, read } from "../../src/kernel/log.ts";
import { lastReports } from "../../src/kernel/reports.ts";
import { effectiveRulings, ranUnder } from "../../src/kernel/solves.ts";
import { existsSync, realpathSync } from "../../src/meta/filesystem.ts";
import { isBoolean, isString } from "../../src/meta/json-shape.ts";
import { keysIf } from "../../src/meta/optional-key.ts";
import { basename, dirname, join } from "../../src/meta/path.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { hashJsonValue } from "../../src/meta/stable-json.ts";
import { plural } from "../../src/meta/text.ts";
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

type ProofSummary = ReturnType<typeof summarizeProof>;

function releaseBarOf(tag: string) {
  const [, maj = "0", , pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag) ?? [];
  return Number(maj) >= 1
    ? { blocking: true, minConfirmed: 2 }
    : { blocking: false, minConfirmed: Number(pat) === 0 ? 2 : 1 };
}

type ReleaseBar = ReturnType<typeof releaseBarOf>;

function familyOf(events: readonly LogEvent[], opening: Opening) {
  const fail = (reason: string) => ({ reason });
  const seats = seatsOf(opening).filter((seat) => seat !== null);
  if (seats.length < 4) return fail("missing seat record(s) in campaign.opened");
  const opened = eventsOf(events, "campaign.opened").flatMap(({ index }) => {
    const one = openingOf(events.slice(0, index + 1));
    return one === null ? [] : [seatsOf(one)];
  });
  const served = events.flatMap(({ data }) => (isString(data.model) ? [data.model] : []));
  const ran = [...new Set([...opened.flat().flatMap((seat) => seat?.model ?? []), ...served])];
  const providers = [...new Set(ran.map((model) => model.split("/")[0] ?? model))];
  const [family = "?", ...others] = providers;
  if (new Set(opened.map((one) => JSON.stringify(one[3]))).size > 1)
    return fail("the solver changed between openings; a proof speaks for one solver");
  if (others.length > 0)
    return fail(`mixed model providers (${providers.join(", ")}); each proof runs one family`);
  if (family === "faux") return fail("synthetic faux provider cannot verify a live run");
  const efforts = seats.map((_, nth) => [...new Set(opened.flatMap((one) => one[nth]?.effort ?? []))]);
  return {
    family,
    model: ran.join(", "),
    efforts: efforts.map((each) => each.join(" then ")).join("/"),
  };
}

function examFault(events: readonly LogEvent[]): string | null {
  if (events.some((e) => e.kind === "checker.admitted"))
    return "scripted checker extensions are outside release evidence";
  const checker = frozenChecker(events);
  if (checker === null) return "exam checker was never frozen";
  const at = events.findLastIndex(({ kind }) => kind === "contract.frozen");
  const { faults, despite, admitted } = events[at]?.data ?? {};
  if (faults !== undefined || despite !== undefined) return "contract was frozen despite faults";
  const later = eventsOf(events.slice(at), "checker.read").flatMap(({ event: { data } }) => data.faults);
  if (later.length > 0) return "the frozen exam read faulty later";
  const unsound = unaudited(events, checkerDigest(checker), true);
  if (unsound !== null) return unsound;
  const [before, kept] = [events.slice(0, at), Array.isArray(admitted) ? admitted : []];
  const bad = [...unadmitted(before, kept, "author"), ...unadmitted(before, kept, "judge")];
  return bad.length > 0 ? `unadmitted instrument(s): ${bad.join(", ")}` : null;
}

function reread(events: readonly LogEvent[]): readonly LogEvent[] {
  const taskOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.task] as const));
  const defective = new Set(
    [...effectiveRulings(events)].flatMap(([solve, ruling]) =>
      ruling === "check-defect" ? [taskOf.get(solve)] : [],
    ),
  );
  const current = lastReports(events).flatMap(({ session, data }) => {
    const [fixed, report] = [fixedIn(events, session), reported(events, session)];
    if (fixed === null || !report?.scored) return [];
    const { settled } = report;
    const own =
      settled === null || settled === UNSETTLED
        ? { events, labels: NO_LABELS }
        : wrongAsFailed(events, new Map(Object.entries(settled.labels)), settled.passes);
    const tasks = executedTasks(startOf(events, session), data).filter((task) => !defective.has(task));
    const { reading, versions, scored, noise } = compared(own.events, { ...fixed, tasks }, own.labels);
    const stands = keysIf(data.reading === "step", () => ({ reading }));
    return [
      { at: "", kind: "comparison.reported", data: { ...data, ...stands, versions, scored, noise } },
    ] as const;
  });
  return [...events, ...current];
}

const attempt = <T>(fn: () => T): { readonly ok: T } | { readonly err: string } => {
  try {
    return { ok: fn() };
  } catch (error) {
    return { err: errorMessage(error) };
  }
};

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
  if (runs.length === 0 || runs.some(({ nth }, i) => nth !== i + 1))
    return fail("launch-run receipts must form a complete sequence starting at run-1");
  if (launches.some(({ dirty }) => !isBoolean(dirty) || dirty))
    return fail("launch receipt recorded uncommitted changes or omitted dirty: false");
  const commits = [...new Set(launches.map(({ commit }) => commit))].filter((one) => one !== headSha);
  if (commits.length > 0)
    return fail(`launch commits are not stack top ${short(headSha)}: ${commits.join(", ")}`);
  const events = read(log);
  const when = (at: unknown) => parseReceiptTimestamp(at) ?? Number.NaN;
  if (!(when(runs[0]?.at) <= when(eventsOf(events, MEASURED_STARTS)[0]?.event.at)))
    return fail(`launch-run-1.json post-dates or cannot verify the first measured event in ${LOG_FILE}`);
  const opening = openingOf(events);
  if (opening === null) return fail("missing campaign.opened record");
  const seated = familyOf(events, opening);
  if ("reason" in seated) return fail(seated.reason);
  const unsound = examFault(events);
  if (unsound !== null) return fail(unsound);
  const reverts = eventsOf(events, "harness.reverted").length;
  if (reverts > 0) return fail(`recorded ${plural(reverts, "revert")}`);
  const { reports, controls, reads } = climbReportData(reread(events));
  if (!controls.some((o) => o.able)) return fail("no powered A/A control recorded");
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
  const steps = reports.filter(({ data }) => data.reading === "step");
  const stepped = new Set(
    eventsOf(events, "harness.promoted").flatMap(({ index, event: { data } }, nth, promotions) => {
      const since = promotions[nth - 1]?.index ?? -1;
      const own = steps.some(
        ({ index: at, data: { fresh, old } }) =>
          at > since && at < index && fresh === data.harness && old === data.from,
      );
      return own && data.despite === undefined ? [index] : [];
    }),
  );
  const confirmed = reads.filter(
    (one) => one.confirmed && one.after === "gain" && stepped.has(one.promotedAt),
  ).length;
  const [opened, folder] = [eventsOf(events, "campaign.opened")[0]?.event, basename(dirname(log))];
  const project = opening.project ?? folder;
  return {
    family,
    confirmed,
    events: events.length,
    key: opened === undefined ? log : hashJsonValue({ at: opened.at, data: opened.data }),
    promptDomain: (opening.prompt ?? project).trim().replaceAll(/\s+/gu, " "),
    projectDomain: domainOf(project),
    summary: `${family} (${model} ${efforts}): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
  };
}

function inspectProof(path: string, headSha: string) {
  const checked = inspectRunIntegrity(path, headSha);
  return "reason" in checked ? checked : { proof: summarizeProof(checked, headSha) };
}

const domainCount = (groups: readonly (readonly ProofSummary[])[], pick: (o: ProofSummary) => string) => {
  const [first = new Set<string>(), ...rest] = groups.map((g) => new Set(g.map(pick)));
  return [...first].filter((d) => rest.every((other) => other.has(d))).length;
};

function proofNotesFor(
  valid: readonly ProofSummary[],
  bar: ReleaseBar,
  { tag, headSha }: { readonly tag: string; readonly headSha: string },
): string[] {
  const notes: string[] = [];
  const [head, min] = [short(headSha), String(bar.minConfirmed)];
  const byFamily = RECOMMENDED_FAMILIES.map((f) => [f, valid.filter((o) => o.family === f)] as const);
  for (const [family, own] of byFamily) {
    if (own.length === 0) {
      const need = `${bar.blocking ? "requires" : "recommended"} >= ${plural(bar.minConfirmed, "confirmed promotion")}${bar.blocking ? ` in a single campaign across >= ${String(DOMAINS)} domains` : ""}`;
      notes.push(`missing fresh ${family} proof at ${head} (${need})`);
    } else if (!bar.blocking) {
      const total = own.reduce((sum, o) => sum + o.confirmed, 0);
      if (total < bar.minConfirmed)
        notes.push(`${family} proof reached ${String(total)}/${min} confirmed promotions at ${head}`);
    } else {
      const qual = own.filter((o) => o.confirmed >= bar.minConfirmed);
      const domains = Math.min(
        domainCount([qual], (o) => o.promptDomain),
        domainCount([qual], (o) => o.projectDomain),
      );
      if (qual.length === 0)
        notes.push(
          `${family} proof reached at most ${String(Math.max(0, ...own.map((o) => o.confirmed)))}/${min} confirmed promotions in a single campaign at ${head}`,
        );
      else if (domains < DOMAINS)
        notes.push(
          `${family} proofs cover ${plural(domains, "domain")} with >= ${min} confirmed promotions in a single campaign; ${tag} requires >= ${String(DOMAINS)}`,
        );
    }
  }
  if (bar.blocking && notes.length === 0) {
    const qualGroups = byFamily.map(([, own]) => own.filter((o) => o.confirmed >= bar.minConfirmed));
    const shared = Math.min(
      domainCount(qualGroups, (o) => o.promptDomain),
      domainCount(qualGroups, (o) => o.projectDomain),
    );
    if (shared < DOMAINS)
      notes.push(
        `proofs share ${plural(shared, "domain")} across ${RECOMMENDED_FAMILIES.join(" + ")} with >= ${min} confirmed promotions in a single campaign; ${tag} requires >= ${String(DOMAINS)} common domains`,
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
  const [bar, byKey] = [releaseBarOf(input.tag), new Map<string, ProofSummary>()];
  for (const path of input.proofs) {
    const checked = attempt(() => inspectProof(path, input.headSha));
    if ("err" in checked) notes.push(`${path}: malformed proof data (${checked.err})`);
    else if ("reason" in checked.ok) notes.push(checked.ok.reason);
    else {
      const { proof } = checked.ok;
      const prev = byKey.get(proof.key);
      if (prev === undefined || proof.events > prev.events) byKey.set(proof.key, proof);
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
