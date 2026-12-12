import { climbReportData } from "../../src/campaign/climb.ts";
import { openingOf } from "../../src/campaign/opening.ts";
import { frozenChecker, unadmitted } from "../../src/kernel/acceptance.ts";
import { eventsOf, LOG_FILE, read } from "../../src/kernel/log.ts";
import { existsSync } from "../../src/meta/filesystem.ts";
import { isString } from "../../src/meta/json-shape.ts";
import { basename, dirname, join } from "../../src/meta/path.ts";
import { plural } from "../../src/meta/text.ts";
import { receipts } from "../runs/receipt.ts";
import { SEED_FILE } from "../runs/registry.ts";
import { short } from "./gate.ts";

const PROOF_FAMILIES = ["claude", "openai-codex"] as const;
type ProofFamily = (typeof PROOF_FAMILIES)[number];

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

function canonicalDomain(project: string | null, fallback: string): string {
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
  const solver = opening?.solver;
  if (opening === null || solver === null || solver === undefined) {
    return { reason: `${path}: missing campaign.opened solver record` };
  }
  const ordered = [opening.seats.builder, opening.seats.examiner, opening.seats.reviewer, solver];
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
  const efforts = seats.map((seat) => seat.effort[0] ?? "?").join("");
  if (efforts !== "hhmm") {
    return { reason: `${path}: seat efforts are ${efforts}, expected policy hhmm` };
  }
  const frozen = frozenChecker(events);
  if (frozen === null) {
    return { reason: `${path}: exam checker was never frozen` };
  }
  const reading = eventsOf(events, "checker.read").at(-1)?.event.data;
  if (
    reading === undefined ||
    reading.contract !== frozen.contract ||
    reading.checks !== frozen.checks ||
    !Array.isArray(reading.rows)
  ) {
    return { reason: `${path}: missing checker.read matching the frozen exam checker` };
  }
  const badInstruments = [
    ...unadmitted(events, undefined, "author"),
    ...unadmitted(events, undefined, "judge"),
  ];
  if (badInstruments.length > 0) {
    return { reason: `${path}: unadmitted instrument(s): ${badInstruments.join(", ")}` };
  }
  const reverts = eventsOf(events, "harness.reverted").length;
  if (reverts > 0) return { reason: `${path}: recorded ${plural(reverts, "revert")}` };
  const { controls, reads } = climbReportData(events);
  const poweredControls = controls.filter((one) => one.able);
  if (poweredControls.length === 0) {
    return { reason: `${path}: no powered A/A control recorded` };
  }
  const aaSteps = controls.filter((one) => one.step).length;
  if (aaSteps > 0) return { reason: `${path}: recorded ${plural(aaSteps, "A/A false step")}` };
  const overridden = new Set(
    eventsOf(events, "harness.promoted").flatMap(({ event: { data } }) =>
      isString(data.harness) && data.despite !== undefined ? [data.harness] : [],
    ),
  );
  const confirmed = reads.filter(
    (one) => one.confirmed && one.after === "gain" && !overridden.has(one.reference),
  ).length;
  return {
    proof: {
      family,
      confirmed,
      domain: canonicalDomain(opening.project, basename(dirname(log))),
      summary: `${family} (${solver.model} ${efforts}): ${plural(confirmed, "confirmed promotion")} at ${short(headSha)}`,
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
        ],
        reasons: [],
      };
}
