import { climbReportData } from "../../src/campaign/climb.ts";
import { openingOf } from "../../src/campaign/opening.ts";
import { isQualifyingStep, unaudited } from "../../src/campaign/scheduler.ts";
import { comparisonsOf } from "../../src/campaign/state.ts";
import { checkerDigest, frozenChecker, isKnownInstrument, unadmitted } from "../../src/kernel/acceptance.ts";
import { codeObjective, type Objective } from "../../src/kernel/contract.ts";
import { eventsOf, isReferenceChange, LOG_FILE, type LogEvent, read } from "../../src/kernel/log.ts";
import { OBJECTIVE } from "../../src/kernel/verify.ts";
import { sha256 } from "../../src/meta/digest.ts";
import { existsSync } from "../../src/meta/filesystem.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString } from "../../src/meta/json-shape.ts";
import { basename, dirname, join } from "../../src/meta/path.ts";
import { plural } from "../../src/meta/text.ts";
import { receipts } from "../runs/receipt.ts";
import { SEED_FILE } from "../runs/registry.ts";
import { short } from "./gate.ts";

const PROOF_FAMILIES = ["claude", "openai-codex"] as const;
type ProofFamily = (typeof PROOF_FAMILIES)[number];
const POLICY_MODELS: Readonly<Record<ProofFamily, string>> = {
  claude: "claude/claude-opus-5-5",
  "openai-codex": "openai-codex/gpt-6.2-sol",
};
const POLICY_EFFORTS = ["high", "high", "medium", "medium"] as const;

interface ProofSummary {
  readonly family: ProofFamily;
  readonly confirmed: number;
  readonly domain: string;
  readonly summary: string;
}

interface ReleaseProofCheck {
  readonly ok: boolean;
  readonly lines: readonly string[];
  readonly reasons: readonly string[];
}

function canonicalDomain(prompt: string | null, project: string | null, fallback: string): string {
  const cleanPrompt = prompt?.trim().replaceAll(/\s+/gu, " ") ?? "";
  if (cleanPrompt !== "") return `prompt:${sha256(cleanPrompt).slice(0, 16)}`;
  const chosen = project !== null && project.trim() !== "" ? project : fallback;
  const raw = chosen.trim().toLowerCase();
  const stripped = raw.replace(
    /-(?:fresh|seeded|run|opus|codex|claude|gpt|forked|stacked|ablation|pr\d+).*$/u,
    "",
  );
  return stripped === "" ? raw : stripped;
}

function releaseBarOf(tag: string): { readonly minConfirmed: number; readonly minDomains: number } {
  const [, maj = "0", min = "0", pat = "0"] = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag) ?? [];
  const [major, minor, patch] = [Number(maj), Number(min), Number(pat)];
  if (major >= 1 && minor === 0 && patch === 0) return { minConfirmed: 6, minDomains: 2 };
  return patch === 0 ? { minConfirmed: 2, minDomains: 1 } : { minConfirmed: 1, minDomains: 1 };
}

const START_EFFORTS: Readonly<Record<string, string>> = {
  "build.started": POLICY_EFFORTS[0],
  "draft.started": POLICY_EFFORTS[1],
  "exam.started": POLICY_EFFORTS[1],
};
const REFEREE_AUDIT_KINDS: ReadonlySet<string> = new Set([
  "referee.draft",
  "referee.finding",
  "referee.pair",
]);

function seatPolicyFault(
  path: string,
  events: readonly LogEvent[],
  opening: NonNullable<ReturnType<typeof openingOf>>,
): { readonly reason: string } | { readonly family: ProofFamily; readonly model: string } {
  const ordered = [opening.seats.builder, opening.seats.examiner, opening.seats.reviewer, opening.solver];
  if (ordered.some((seat) => seat === null)) {
    return { reason: `${path}: missing seat record(s) in campaign.opened` };
  }
  const seats = ordered.filter((seat): seat is NonNullable<typeof seat> => seat !== null);
  const providers = [...new Set(seats.map((seat) => seat.model.split("/")[0] ?? ""))];
  if (providers.length !== 1) {
    return { reason: `${path}: mixed model providers (${providers.join(", ")}); each proof runs one family` };
  }
  const family = PROOF_FAMILIES.find((one) => one === providers[0]);
  if (family === undefined) {
    return {
      reason: `${path}: provider ${providers[0] ?? "unknown"} is not in ${PROOF_FAMILIES.join(", ")}`,
    };
  }
  const expectedModel = POLICY_MODELS[family];
  const badModel = seats.find((seat) => seat.model !== expectedModel);
  if (badModel !== undefined) {
    return { reason: `${path}: seat model ${badModel.model} does not match policy ${expectedModel}` };
  }
  if (!seats.every((seat, i) => seat.effort === POLICY_EFFORTS[i])) {
    const seen = seats.map((seat) => seat.effort).join("/");
    return { reason: `${path}: seat efforts are ${seen}, expected policy ${POLICY_EFFORTS.join("/")}` };
  }
  for (const { kind, data } of events) {
    const expectedStartEffort = START_EFFORTS[kind];
    if (expectedStartEffort !== undefined) {
      const [m, e] = [asString(data.model), asString(data.effort)];
      if (m !== expectedModel || e !== expectedStartEffort) {
        return {
          reason: `${path}: executed ${kind} on ${m ?? "?"}/${e ?? "?"}, expected policy ${expectedModel}/${expectedStartEffort}`,
        };
      }
    } else if (kind === "condition.recorded") {
      const cond = asRecord(data.condition);
      const [m, e] = [asString(cond?.model), asString(cond?.effort)];
      if (m !== expectedModel || e !== POLICY_EFFORTS[3]) {
        return {
          reason: `${path}: executed solve condition ${m ?? "?"}/${e ?? "?"}, expected ${expectedModel}/${POLICY_EFFORTS[3]}`,
        };
      }
    } else if (kind === "comparison.started") {
      const rev = asString(asRecord(data.judge)?.reviewer);
      if (rev !== null && rev !== expectedModel) {
        return { reason: `${path}: comparison judge ran ${rev}, expected policy ${expectedModel}` };
      }
    } else if (REFEREE_AUDIT_KINDS.has(kind)) {
      if (kind === "referee.finding" && !isString(data.reader) && !isString(data.model)) continue;
      const [m, e] = [asString(data.model), asString(data.effort)];
      if (m !== expectedModel || e !== POLICY_EFFORTS[2]) {
        return {
          reason: `${path}: executed ${kind} on ${m ?? "?"}/${e ?? "?"}, expected policy ${expectedModel}/${POLICY_EFFORTS[2]}`,
        };
      }
    }
  }
  return { family, model: expectedModel };
}

function declaredRowIds(draft: ReturnType<typeof asRecord>): string[] {
  if (draft === null) return [];
  const checkIds = Array.isArray(draft.checks)
    ? draft.checks.flatMap((check) => {
        const id = asString(asRecord(check)?.id);
        return id !== null && id !== "" ? [id] : [];
      })
    : [];
  const rawObj = asRecord(draft.objective);
  const obj = rawObj === null ? undefined : parseJsonAs<Objective>(rawObj);
  const judgedIds = (Array.isArray(obj?.items) ? obj.items : []).flatMap((item) =>
    item.kind === "judge" ? [item.id] : [],
  );
  return [...checkIds, ...(codeObjective(obj) === undefined ? [] : [OBJECTIVE.id]), ...judgedIds];
}

function checkerProofFault(path: string, events: readonly LogEvent[]): string | null {
  const frozenEntry = eventsOf(events, "contract.frozen").at(-1);
  const frozenEvent = frozenEntry?.event.data;
  const frozen = frozenChecker(events);
  if (frozen === null || frozenEntry === undefined || frozenEvent === undefined) {
    return `${path}: exam checker was never frozen`;
  }
  const frozenAt = frozenEntry.index;
  if (frozen.tools === undefined) {
    return `${path}: frozen exam checker lacks verifier tools identity`;
  }
  if ((isNumber(frozenEvent.faults) && frozenEvent.faults > 0) || isString(frozenEvent.despite)) {
    return `${path}: contract was frozen despite faults`;
  }
  const readEntry = eventsOf(events, "checker.read").at(-1);
  const reading = readEntry?.event.data;
  const rows = Array.isArray(reading?.rows) ? reading.rows : [];
  const rowIds = rows.flatMap((row) => {
    const r = asRecord(row);
    const [id, instrument] = [asString(r?.id), asString(r?.instrument)];
    return id !== null && id !== "" && instrument !== null && isKnownInstrument(instrument) ? [id] : [];
  });
  const rowIdSet = new Set(rowIds);
  const validRows = rows.length > 0 && rowIds.length === rows.length && rowIdSet.size === rows.length;
  if (
    readEntry === undefined ||
    readEntry.index > frozenAt ||
    reading === undefined ||
    reading.contract !== frozen.contract ||
    reading.checks !== frozen.checks ||
    asString(reading.tools) !== frozen.tools ||
    !validRows ||
    !Array.isArray(reading.faults) ||
    reading.faults.length > 0
  ) {
    return `${path}: missing fault-free checker.read matching the frozen exam checker`;
  }
  const draftedEntry = eventsOf(events, "exam.drafted").at(-1);
  const draftSession = asString(draftedEntry?.event.data.session);
  if (draftedEntry === undefined || draftSession === null || draftedEntry.index >= frozenAt) {
    return `${path}: missing drafted exam session before contract.frozen`;
  }
  const declared = declaredRowIds(asRecord(draftedEntry.event.data.draft));
  if (declared.length === 0) {
    return `${path}: drafted exam declared no checks`;
  }
  const missingRows = declared.filter((id) => !rowIdSet.has(id));
  if (missingRows.length > 0) {
    return `${path}: checker.read omitted declared row(s): ${missingRows.join(", ")}`;
  }
  const auditFault = unaudited(events, checkerDigest(frozen), true);
  if (auditFault !== null) {
    return `${path}: ${auditFault}`;
  }
  const sessionAudits = eventsOf(events, "referee.draft").filter(
    ({ event: { data } }) => data.session === draftSession,
  );
  const auditEntry =
    sessionAudits.length > 0
      ? sessionAudits.at(-1)
      : eventsOf(events, "referee.draft").findLast(({ index }) => index < draftedEntry.index);
  if (auditEntry === undefined || auditEntry.index >= frozenAt) {
    return `${path}: independent draft audit did not precede contract.frozen`;
  }
  const earlyExecution = eventsOf(events, [
    "comparison.started",
    "build.started",
    "solve.started",
    "exam.started",
  ]).find(({ index }) => index < frozenAt);
  if (earlyExecution !== undefined) {
    return `${path}: ${earlyExecution.event.kind} preceded contract.frozen`;
  }
  for (const {
    event: { data },
  } of eventsOf(events, "condition.recorded")) {
    const cond = asRecord(data.condition);
    if (asString(cond?.contract) !== frozen.contract) {
      return `${path}: solve condition contract differs from frozen exam contract`;
    }
    if (asString(cond?.verifierTools) !== frozen.tools) {
      return `${path}: solve condition verifierTools differs from frozen exam tools`;
    }
  }
  const badInstruments = [
    ...unadmitted(events, undefined, "author"),
    ...unadmitted(events, undefined, "judge"),
  ];
  return badInstruments.length > 0 ? `${path}: unadmitted instrument(s): ${badInstruments.join(", ")}` : null;
}

function inspectProof(
  path: string,
  headSha: string,
): { readonly reason: string } | { readonly proof: ProofSummary } {
  const log = path.endsWith(LOG_FILE) ? path : join(path, LOG_FILE);
  if (!existsSync(log)) return { reason: `${path}: missing ${LOG_FILE}` };
  if (existsSync(join(dirname(log), SEED_FILE))) {
    return { reason: `${path}: seeded run (${SEED_FILE} present); release proofs require fresh runs` };
  }
  const launches = receipts(log);
  if (launches.length === 0) return { reason: `${path}: no launch-run-*.json receipt found` };
  if (launches.some((one) => one.dirty)) {
    return { reason: `${path}: launch receipt recorded uncommitted changes` };
  }
  if (!launches.every((one) => one.commit === headSha)) {
    const seen = [...new Set(launches.map((one) => short(one.commit)))].join(", ");
    return { reason: `${path}: ran at ${seen}, not stack top ${short(headSha)}` };
  }
  const events = read(log);
  const opening = openingOf(events);
  if (!opening?.solver) {
    return { reason: `${path}: missing campaign.opened solver record` };
  }
  const seated = seatPolicyFault(path, events, opening);
  if ("reason" in seated) return seated;
  const checkerFault = checkerProofFault(path, events);
  if (checkerFault !== null) return { reason: checkerFault };
  const reverts = eventsOf(events, "harness.reverted").length;
  if (reverts > 0) return { reason: `${path}: recorded ${plural(reverts, "revert")}` };
  const { controls, reads } = climbReportData(events);
  const poweredControls = controls.filter((one) => one.able);
  if (poweredControls.length === 0) {
    return { reason: `${path}: no powered A/A control recorded` };
  }
  const aaSteps = controls.filter((one) => one.step).length;
  if (aaSteps > 0) return { reason: `${path}: recorded ${plural(aaSteps, "A/A false step")}` };
  const comparisonsBySession = new Map(comparisonsOf(events).map((comp) => [comp.id, comp]));
  const refChanges = events
    .map(({ kind }, index) => (isReferenceChange(kind) ? index : -1))
    .filter((index) => index >= 0);
  const validPromotions = new Set(
    eventsOf(events, "harness.promoted").flatMap(({ index: promoAt, event: { data } }) => {
      const [harness, from] = [asString(data.harness), asString(data.from)];
      if (harness === null || from === null || data.despite !== undefined) return [];
      const prevRefAt = refChanges.findLast((at) => at < promoAt) ?? -1;
      const rests = Array.isArray(data.rests) ? data.rests : [];
      const supported = rests.some((entry) => {
        const comp = comparisonsBySession.get(asString(asRecord(entry)?.comparison) ?? "");
        if (comp?.report == null || comp.reported >= promoAt) return false;
        return isQualifyingStep(
          {
            at: comp.at,
            fresh: comp.fresh,
            old: comp.old,
            reading: asString(comp.report.reading),
            screened: comp.report.screened === true,
          },
          { after: prevRefAt, before: promoAt, fresh: harness, old: from },
        );
      });
      return supported ? [promoAt] : [];
    }),
  );
  const confirmed = reads.filter(
    (one) => one.confirmed && one.after === "gain" && validPromotions.has(one.promotedAt),
  ).length;
  return {
    proof: {
      family: seated.family,
      confirmed,
      domain: canonicalDomain(opening.prompt, opening.project, basename(dirname(log))),
      summary: `${seated.family} (${seated.model} hhmm): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
    },
  };
}

export function checkReleaseProofs(input: {
  readonly tag: string;
  readonly headSha: string;
  readonly proofs: readonly string[];
  readonly waive: string | null;
}): ReleaseProofCheck {
  if (input.waive !== null) {
    const why = input.waive.trim();
    return why === ""
      ? { ok: false, lines: [], reasons: ["--waive-proof requires a non-empty operator reason"] }
      : { ok: true, lines: [`release proof gate waived for ${input.tag}: ${why}`], reasons: [] };
  }
  const bar = releaseBarOf(input.tag);
  const reasons: string[] = [];
  const valid: ProofSummary[] = [];
  for (const path of input.proofs) {
    const checked = inspectProof(path, input.headSha);
    if ("reason" in checked) reasons.push(checked.reason);
    else valid.push(checked.proof);
  }
  for (const family of PROOF_FAMILIES) {
    const own = valid.filter((one) => one.family === family);
    const qualified = own.filter((one) => one.confirmed >= bar.minConfirmed);
    if (qualified.length === 0) {
      const best = Math.max(0, ...own.map((one) => one.confirmed));
      reasons.push(
        own.length === 0
          ? `missing fresh ${family} proof at ${short(input.headSha)} (need >= ${plural(bar.minConfirmed, "confirmed promotion")})`
          : `${family} proof reached ${String(best)}/${String(bar.minConfirmed)} confirmed promotions at ${short(input.headSha)}`,
      );
      continue;
    }
    const domains = new Set(qualified.map((one) => one.domain)).size;
    if (domains < bar.minDomains) {
      reasons.push(
        `${family} proofs cover ${plural(domains, "domain")}; ${input.tag} requires >= ${String(bar.minDomains)}`,
      );
    }
  }
  return reasons.length > 0
    ? { ok: false, lines: [], reasons }
    : {
        ok: true,
        lines: [
          `release proof gate cleared for ${input.tag} (${PROOF_FAMILIES.join(" + ")}, >= ${String(bar.minConfirmed)} confirmed/family):`,
          ...valid.map((one) => `  ${one.summary}`),
          ...(bar.minConfirmed >= 2
            ? [
                "  operator check (AGENTS.md §11): verify a reported factor moved past inter-run spread before tagging a minor/major release",
              ]
            : []),
        ],
        reasons: [],
      };
}
