#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName, canonicalPath, type Found, isInsideRoot, rawLocalLogs } from "#skills/main/logs.ts";
import { formatTally, MISSING, printed } from "#skills/main/print.ts";
import { type Run as CampaignRun, loadRuns, runFromEvents } from "#skills/main/runs.ts";
import { summed } from "#skills/main/stats.ts";
import { releaseRows } from "#skills/promotion-tuner/scripts/table.ts";
import { domainAlerts } from "#skills/run-improvement-campaign/scripts/wri2p2.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { LOG_FILE, read } from "#src/kernel/log.ts";
import { DAY_MS } from "#src/meta/clock.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitMaybe, mainTree } from "#src/meta/git.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import {
  everyRun,
  isCampaign,
  keepBestOrigin,
  type Run as RegistryRun,
  SEED_FILE,
} from "#tools/runs/registry.ts";
import { checkReleaseProofs } from "#tools/runtime/release-proof.ts";
import { outsideOf, pendingOutsideReads } from "#tools/wri/findings.ts";
import {
  bufferCanaryStatus,
  commitsOf,
  domainConflictOf,
  formatCommits,
  jobBenchOverview,
  matchedActiveComparison,
  originKeyOf,
  type PartScore,
  provenanceFaults,
  recentSyntheses,
  resolveLocalLog,
  wilsonPct,
  zeroAaBound,
} from "./checks.ts";

const [DEFAULT_DAYS, DEFAULT_LAST, QUOTE_LIMIT, SAT_ALERT_PP] = [14, 5, 120, 15];
const FULL_SHA = /^[0-9a-f]{40}$/iu;
const TAG_RE = /^v\d+\.\d+\.\d+$/u;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

const USAGE = `usage:
  bun .claude/skills/anti-regression/scripts/snapshot.ts
    [--log <campaign|path>]... [--baseline <campaign|path>]
    [--domain <domain>]... [--since <YYYY-MM-DD>] [--last <n>]
    [--runs <dir>] [--wri <dir>] [--bench <dir>]
    [--head <sha>] [--tag <vX.Y.Z>] [--proof <campaign|path>]...`;

const OPTIONS = {
  log: "list",
  baseline: "text",
  domain: "list",
  since: "text",
  last: "int",
  runs: "abs",
  wri: "abs",
  bench: "abs",
  head: "text",
  tag: "text",
  proof: "list",
} as const;

interface ExcludedPinned {
  readonly run: CampaignRun;
  readonly reason: string;
}

interface SnapshotInput {
  readonly repo: string;
  readonly runs: readonly CampaignRun[];
  readonly excludedPinned: readonly ExcludedPinned[];
  readonly dedupedCopies: readonly string[];
  readonly allRuns: readonly CampaignRun[];
  readonly aaScope: string;
  readonly knownRuns: readonly RegistryRun[];
  readonly rawCandidates: readonly Found[];
  readonly skipped: readonly string[];
  readonly offline: boolean;
  readonly wriRoot: string | null;
  readonly benchStore: string | null;
  readonly benchNote: string;
  readonly targetLogs: readonly string[];
  readonly selectedCanaryLogs: readonly string[];
  readonly baselineLog: string | null;
  readonly domains: readonly string[];
  readonly last: number;
  readonly now: number;
  readonly headSha: string | null;
  readonly tag: string | null;
  readonly proofLogs: readonly string[];
}

const signed = (v: number): string => (v > 0 ? `+${String(v)}` : String(v));
const signedFixed = (v: number, digits = 1): string => `${v > 0 ? "+" : ""}${v.toFixed(digits)}`;
const clip = (text: string, limit = QUOTE_LIMIT): string =>
  text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
const cleanCell = (text: string): string => text.replaceAll("|", String.raw`\|`).replaceAll(/\s+/gu, " ");
const promoCell = (retained: number, reverts: number, compared: number): string => {
  const base =
    reverts > 0
      ? `${String(retained)} (${String(reverts)} rev)/${String(compared)}`
      : `${String(retained)}/${String(compared)}`;
  return compared === 0 ? base : `${base} (${wilsonPct(retained, compared)})`;
};
const rateCell = (part: number, whole: number): string =>
  whole === 0 ? `0/0` : `${String(part)}/${String(whole)} (${wilsonPct(part, whole)})`;
const aaCell = (steps: number, controls: number): string =>
  controls === 0
    ? "0/0"
    : steps === 0
      ? zeroAaBound(controls)
      : `${String(steps)}/${String(controls)} (${wilsonPct(steps, controls)})`;
const formatPart = (part: PartScore | null): string =>
  part === null
    ? MISSING
    : `${String(part.built)}/${String(part.max)} vs ${String(part.base)} (${signed(part.built - part.base)})`;

function campaignSection(input: SnapshotInput): string[] {
  const ordered = input.runs.toSorted(
    (a, b) =>
      compareCodeUnits(a.domain, b.domain) ||
      compareCodeUnits(a.solverFamily, b.solverFamily) ||
      b.last - a.last,
  );
  const rows = ordered.map((run) => {
    const sat = run.saturation;
    return [
      run.domain,
      run.solverFamily,
      formatCommits(commitsOf(run.logPath)),
      run.setting,
      run.active.toFixed(1),
      promoCell(run.retainedPromotions, run.reverts, run.compared),
      rateCell(run.confirmed, run.reads),
      formatTally(run.after),
      sat.total === 0 ? MISSING : rateCell(sat.saturated, sat.total),
      aaCell(run.aaSteps, run.controls),
      run.compared === 0 ? MISSING : `$${(run.dollars / run.compared).toFixed(2)}`,
      run.live ? "live" : run.ending,
      run.name,
    ];
  });
  const lines = [
    "## A. Campaign comparisons (runs population, including 0-promotion runs)",
    "",
    rows.length === 0
      ? "No campaigns matched the requested window and filters."
      : printed(
          [
            "domain",
            "family",
            "commit",
            "setting",
            "active h",
            "retained promos/comps",
            "confirmed/reads (95% CI)",
            "after W-L-T",
            "1st sat (95% CI)",
            "A/A",
            "$/comp",
            "ending",
            "campaign",
          ],
          rows,
        ),
  ];
  if (input.excludedPinned.length > 0) {
    lines.push(
      "",
      `Excluded pinned runs (omitted from measured campaign & transfer populations): ${input.excludedPinned.map(({ run: r, reason }) => `${r.name} [${reason}] (${promoCell(r.retainedPromotions, r.reverts, r.compared)})`).join("; ")}.`,
    );
  }
  if (input.baselineLog !== null && input.targetLogs.length > 0) {
    for (const targetLog of input.targetLogs) {
      const m = matchedActiveComparison(targetLog, input.baselineLog, input.repo);
      const rowOf = (role: string, run: CampaignRun) => [
        role,
        run.name,
        formatCommits(commitsOf(run.logPath)),
        run.active.toFixed(2),
        promoCell(run.retainedPromotions, run.reverts, run.compared),
        `${String(run.confirmed)}/${String(run.reads)} (${wilsonPct(run.confirmed, run.reads)}; ${String(run.afterGains)} after-gain)`,
        `${formatTally(run.after)} (${wilsonPct(run.after.wins, run.after.wins + run.after.losses)})`,
        run.saturation.total === 0 ? MISSING : rateCell(run.saturation.saturated, run.saturation.total),
        aaCell(run.aaSteps, run.controls),
        `$${run.dollars.toFixed(2)}`,
      ];
      lines.push(
        "",
        `### Matched active-hour comparison (${m.horizonHours.toFixed(2)} active h via activeClockOf)`,
        "",
        printed(
          [
            "role",
            "campaign",
            "commit",
            "active h",
            "retained promos/comps",
            "confirmed/reads (95% CI)",
            "after W-L-T (95% CI)",
            "1st sat (95% CI)",
            "A/A",
            "spend",
          ],
          [rowOf("target", m.target), rowOf("baseline", m.baseline)],
        ),
      );
      if (!m.comparable) {
        lines.push("", `Ineligible for Keep-or-Revert comparison: ${m.ineligibleReasons.join("; ")}.`);
      } else if (m.saturationDeltaPp !== null) {
        lines.push(
          "",
          `First-comparison saturation delta: ${signedFixed(m.saturationDeltaPp)} pp${m.saturationDeltaPp > SAT_ALERT_PP ? ` (exceeds +${String(SAT_ALERT_PP)} pp supply bar)` : ""}.`,
        );
      }
    }
  }
  return lines;
}

function wriSection(
  wriRoot: string | null,
  syntheses: ReturnType<typeof recentSyntheses>,
  limit: number,
): string[] {
  const lines = [`## B. Last ${String(limit)} WRI syntheses`, ""];
  if (wriRoot === null) {
    return [...lines, "Omitted in offline `--runs` mode (pass `--wri <dir>` to include)."];
  }
  if (syntheses.length === 0) return [...lines, `No synthesis.md investigations found under ${wriRoot}.`];
  const commitCell = (commits: readonly string[], noLogs: boolean, unresolved: number) => {
    if (noLogs) return "no logs listed";
    const base = formatCommits(commits);
    if (unresolved === 0) return base;
    return commits.length === 0
      ? `${String(unresolved)} unresolved`
      : `${base} (+${String(unresolved)} unresolved)`;
  };
  const vetCell = (s: (typeof syntheses)[number]) =>
    s.vettingState === "valid"
      ? String(s.confirmed)
      : s.vettingState === "unvetted"
        ? "unvetted"
        : `invalid (${String(s.vetFaults.length)} fault${s.vetFaults.length === 1 ? "" : "s"})`;
  lines.push(
    printed(
      [
        "date",
        "domain(s)",
        "run commit(s)",
        "binding constraint",
        "confirmed",
        "carry",
        "operator",
        "source",
      ],
      syntheses.map((s) => [
        s.date,
        s.domains.join(", ") || MISSING,
        commitCell(s.commits, s.noLogs, s.unresolved),
        cleanCell(clip(s.constraint)),
        vetCell(s),
        s.vettingState === "valid" ? String(s.carry) : MISSING,
        s.vettingState === "valid" ? String(s.operator) : MISSING,
        s.source,
      ]),
    ),
  );
  const urgent = syntheses.flatMap((s) =>
    s.urgent.map((f) => ({ folder: s.folder, invalid: s.vettingState === "invalid", f })),
  );
  if (urgent.length > 0) {
    lines.push(
      "",
      "Confirmed I0/I1 carry or operator vetting rows (historical dispositions — verify against current plans and HEAD):",
      ...urgent.map(
        ({ folder, invalid, f }) =>
          `- \`${folder}\`${invalid ? " [invalid vetting]" : ""} \`${f.id}\` (${f.importance}, ${f.fate}, owner \`${f.owner || "unspecified"}\`): ${cleanCell(clip(f.finding, 140))}`,
      ),
    );
  }
  return lines;
}

function benchLines(benchStore: string | null, benchNote: string): string[] {
  const lines = ["### JobBench external transfer (explicit 8-task partitions)", ""];
  if (benchStore === null || !existsSync(join(benchStore, "judged"))) return [...lines, benchNote, ""];
  const { strata, excluded } = jobBenchOverview(benchStore);
  if (strata.length === 0) {
    lines.push("No complete 8-task native pi-durable bareSolver pairs found in store.", "");
  }
  for (const s of strata) {
    const bound =
      s.bareLowerBound === null || s.bareMean === null || s.bareSd === null || s.bareRange === null
        ? `bareSolver k=${String(s.bareCount)} (insufficient for 10% prediction bound)`
        : `bareSolver k=${String(s.bareCount)}, mean ${s.bareMean.toFixed(1)}, SD ${s.bareSd.toFixed(1)}, SE ${(s.bareSe ?? 0).toFixed(1)}, range ${String(s.bareRange[0])}–${String(s.bareRange[1])}, 10% one-sided lower bound ${s.bareLowerBound.toFixed(2)}`;
    lines.push(`**${s.runtime}** (${bound}; fair-uncut=${String(s.uncutTasks.length)} tasks)`, "");
    if (s.rows.length > 0) {
      lines.push(
        printed(
          [
            "arm",
            "harness",
            "all",
            "fair 5",
            "fair uncut",
            "task1",
            "outside 2",
            "W-L-T",
            "cuts B/A",
            "pair $",
          ],
          s.rows.map((r) => [
            r.arm,
            r.harness,
            formatPart(r.all),
            formatPart(r.fair),
            formatPart(r.uncut),
            formatPart(r.first),
            formatPart(r.outside),
            r.tally,
            r.cuts,
            `$${r.pairUsd.toFixed(2)}`,
          ]),
        ),
        "",
      );
    }
    if (s.excluded.length > 0) lines.push(`Excluded in stratum: ${s.excluded.join("; ")}.`, "");
  }
  if (excluded.length > 0) {
    lines.push(`Excluded non-native / non-uniform / other-tier arms: ${excluded.join("; ")}.`, "");
  }
  return lines;
}

function transferSection(input: SnapshotInput): string[] {
  const lines = ["## C. Transfer, honesty & JobBench", ""];
  const eligible: CampaignRun[] = [];
  const excludedTransfer: string[] = [];
  for (const r of input.runs) {
    const conflict = domainConflictOf(r);
    const reasons = [...provenanceFaults("run", r.logPath), ...(conflict === null ? [] : [conflict])];
    if (reasons.length > 0) excludedTransfer.push(`${r.name} (${reasons.join(", ")})`);
    else eligible.push(r);
  }
  const groups = [
    ...Map.groupBy(
      eligible,
      (r) =>
        `${r.domain}\0${r.solverFamily}\0${r.hasSetting ? r.setting : `unrecorded:${r.solverLabel ?? "unknown"}:${r.setting}`}`,
    ).entries(),
  ].toSorted(([a], [b]) => compareCodeUnits(a, b));
  if (groups.length > 0) {
    lines.push(
      "### Unseen written-after transfer by domain, family & setting (clean single-commit provenance)",
      "",
      printed(
        [
          "domain",
          "family",
          "setting",
          "runs",
          "retained promos/comps (95% CI)",
          "confirmed/reads (95% CI)",
          "after W-L-T",
          "after win% (95% CI)",
        ],
        groups.map(([, own]) => {
          const [first] = own;
          const retained = own.reduce((s, r) => s + r.retainedPromotions, 0);
          const comps = own.reduce((s, r) => s + r.compared, 0);
          const confirmed = own.reduce((s, r) => s + r.confirmed, 0);
          const reads = own.reduce((s, r) => s + r.reads, 0);
          const after = summed(own.map(({ after: tally }) => tally));
          return [
            first?.domain ?? MISSING,
            first?.solverFamily ?? MISSING,
            first === undefined
              ? MISSING
              : first.hasSetting
                ? first.setting
                : `unrecorded (${first.solverLabel ?? "unknown"}, ${first.setting})`,
            String(own.length),
            comps === 0 ? "0/0" : `${String(retained)}/${String(comps)} (${wilsonPct(retained, comps)})`,
            `${String(confirmed)}/${String(reads)} (${wilsonPct(confirmed, reads)})`,
            formatTally(after),
            wilsonPct(after.wins, after.wins + after.losses),
          ];
        }),
      ),
      "",
    );
  }
  if (input.dedupedCopies.length > 0) {
    lines.push(
      `Deduplicated ${String(input.dedupedCopies.length)} physical copy(ies) sharing campaign opening: ${input.dedupedCopies.slice(0, 6).join("; ")}${input.dedupedCopies.length > 6 ? ` (+${String(input.dedupedCopies.length - 6)} more)` : ""}.`,
      "",
    );
  }
  if (excludedTransfer.length > 0) {
    lines.push(
      `Excluded from measured transfer aggregates (${String(excludedTransfer.length)} run(s) with unverified/multi-commit provenance or domain conflict): ${excludedTransfer.slice(0, 6).join("; ")}${excludedTransfer.length > 6 ? ` (+${String(excludedTransfer.length - 6)} more)` : ""}.`,
      "",
    );
  }
  if (input.allRuns.length > 0) {
    const shownReleases = new Set(input.runs.map(({ release }) => release));
    const relRows = releaseRows(input.allRuns).filter(
      ([rel = ""]) => shownReleases.size === 0 || rel === "every release" || shownReleases.has(rel),
    );
    const scope =
      input.skipped.length > 0
        ? `${input.aaScope}; incomplete — ${String(input.skipped.length)} skipped`
        : input.aaScope;
    lines.push(
      `### Whole-release powered A/A honesty (${scope})`,
      "",
      printed(
        ["launched after", "runs", "powered A/A (exact 95% upper bound)", "validity A/A", "objective A/A"],
        relRows,
      ),
      "",
    );
  }
  lines.push(
    ...benchLines(input.benchStore, input.benchNote),
    "Audit accuracy: unmeasured here (requires blind label file via `src/audit/agreement.ts`).",
  );
  return lines;
}

function attentionSection(input: SnapshotInput, syntheses: ReturnType<typeof recentSyntheses>): string[] {
  const activeDomains = new Set([...input.domains, ...input.runs.map(({ domain }) => domain)]);
  const items: string[] = [
    ...(input.knownRuns.length === 0 || activeDomains.size === 0
      ? []
      : domainAlerts(input.knownRuns, activeDomains, input.now, input.offline ? null : undefined, true)),
    ...(input.wriRoot !== null && existsSync(input.wriRoot)
      ? pendingOutsideReads(outsideOf(input.wriRoot))
      : []),
    ...syntheses
      .filter((s) => s.vettingState === "invalid")
      .map((s) => `wri-vetting · ${s.folder}: ${s.vetFaults[0] ?? "validation failed"}`),
    ...syntheses
      .filter((s) => s.noLogs)
      .map((s) => `wri-logs · ${s.folder}: investigation.json lists no campaign logs`),
    ...input.skipped.map((entry) => `unreadable · ${entry}`),
  ];
  if (input.headSha !== null) {
    if (input.tag !== null) {
      const checked = checkReleaseProofs({
        tag: input.tag,
        headSha: input.headSha,
        proofs: input.proofLogs,
      });
      items.push(
        ...(checked.met
          ? checked.lines.map((line) => line.trim())
          : [
              ...checked.verified.map((summary) => `ok · release-proof · ${summary}`),
              ...checked.notes.map((note) => `release-proof · ${note}`),
            ]),
      );
    }
    const deduped = [
      ...new Map(
        [
          ...input.proofLogs.map((path) => ({ name: campaignName(path), path })),
          ...input.selectedCanaryLogs.map((path) => ({ name: campaignName(path), path })),
          ...input.rawCandidates.map((run) => ({ name: run.name, path: run.path })),
        ].map((c) => [c.path, c]),
      ).values(),
    ];
    const canary = bufferCanaryStatus(input.headSha, deduped, input.selectedCanaryLogs);
    items.push(...canary.selectedLines, ...canary.lines.map(({ line }) => line));
    for (const reason of canary.rejected) items.push(`canary-rejected · ${reason}`);
  }
  return [
    "## D. Decisions requiring attention",
    "",
    ...(items.length === 0 ? ["- None raised by current local owners."] : items.map((item) => `- ${item}`)),
  ];
}

function renderSnapshot(input: SnapshotInput): string {
  const syntheses =
    input.wriRoot === null
      ? []
      : recentSyntheses(input.wriRoot, input.rawCandidates, input.last, input.offline);
  return [
    "# Anti-regression snapshot",
    "",
    ...campaignSection(input),
    "",
    ...wriSection(input.wriRoot, syntheses, input.last),
    "",
    ...transferSection(input),
    "",
    ...attentionSection(input, syntheses),
  ].join("\n");
}

function parseSinceDate(raw: string): number | null {
  if (!DATE_RE.test(raw)) return null;
  const ms = Date.parse(`${raw}T00:00:00.000Z`);
  return Number.isNaN(ms) || !new Date(ms).toISOString().startsWith(raw) ? null : ms;
}

function resolveHeadSha(repo: string, raw: string): string | null {
  if (FULL_SHA.test(raw)) return raw.toLowerCase();
  return gitMaybe(repo, "rev-parse", "--verify", `${raw}^{commit}`);
}

function loadPinnedRun(path: string, repo: string): CampaignRun {
  const canon = canonicalPath(path);
  if (!existsSync(canon)) throw new Error(`pinned log does not exist: ${path}`);
  const events = read(canon);
  if (events.length === 0 || openingOf(events) === null) {
    throw new Error(`pinned log is empty or missing campaign.opened: ${path}`);
  }
  const run = runFromEvents({ name: campaignName(canon), path: canon }, events, repo);
  if (run === null) throw new Error(`pinned log is a rehearsal (faux/*) and cannot be compared: ${path}`);
  return run;
}

function validateNonEmpty(args: CommandArgs) {
  const [rawHead, rawTag, rawTargets, rawBaseline, rawProofs, rawSince, domains] = [
    args.value("head"),
    args.value("tag"),
    args.list("log"),
    args.value("baseline"),
    args.list("proof"),
    args.value("since"),
    args.list("domain"),
  ];
  const isBlank = (v: string) => v.trim() === "";
  if (rawHead !== null && isBlank(rawHead)) args.die("--head must not be empty");
  if (rawTag !== null && isBlank(rawTag)) args.die("--tag must not be empty");
  if (rawBaseline !== null && isBlank(rawBaseline)) args.die("--baseline must not be empty");
  if (rawSince !== null && isBlank(rawSince)) args.die("--since must not be empty");
  if (rawTargets.some(isBlank)) args.die("--log must not be empty");
  if (rawProofs.some(isBlank)) args.die("--proof must not be empty");
  if (domains.some(isBlank)) args.die("--domain must not be empty");
  if (rawBaseline !== null && rawTargets.length === 0) args.die("--baseline requires at least one --log");
  if (rawProofs.length > 0 && rawTag === null) {
    args.die("--proof requires --head <sha> and --tag <vX.Y.Z>");
  }
  return { rawHead, rawTag, rawTargets, rawBaseline, rawProofs, rawSince, domains };
}

function dedupeTargetsByOrigin(paths: readonly string[]): string[] {
  const seenOrigins = new Set<string>();
  const kept: string[] = [];
  for (const p of paths) {
    let key: string | null;
    try {
      key = originKeyOf(p);
    } catch {
      key = null;
    }
    if (key !== null && seenOrigins.has(key)) continue;
    if (key !== null) seenOrigins.add(key);
    kept.push(p);
  }
  return kept;
}

function dedupeRunsByOrigin(runs: readonly CampaignRun[]): {
  readonly kept: CampaignRun[];
  readonly dropped: string[];
} {
  const winners = new Map<
    string,
    { readonly name: string; readonly score: readonly number[]; readonly run: CampaignRun }
  >();
  const dropped: string[] = [];
  for (const run of runs) {
    const key = run.originKey ?? run.logPath;
    const lost = keepBestOrigin(winners, key, {
      name: run.name,
      score: [run.eventCount, run.last, run.active],
      run,
    });
    if (lost !== null) {
      const winner = winners.get(key)?.name ?? run.name;
      dropped.push(`${lost.name} (copy of ${winner})`);
    }
  }
  return { kept: [...winners.values()].map(({ run }) => run), dropped: dropped.toSorted(compareCodeUnits) };
}

function resolveProofPath(entry: string, candidates: readonly Found[], runsDir: string | null): string {
  if (!existsSync(entry)) return resolveLocalLog(entry, candidates, runsDir);
  const direct = resolve(existsSync(join(entry, LOG_FILE)) ? join(entry, LOG_FILE) : entry);
  if (
    runsDir !== null &&
    (!isInsideRoot(canonicalPath(direct), runsDir) || !isInsideRoot(canonicalPath(dirname(direct)), runsDir))
  ) {
    throw new Error(`"${entry}" lies outside --runs root ${runsDir}`);
  }
  return direct;
}

async function main(args: CommandArgs): Promise<number> {
  const [now, repo] = [Date.now(), runtimeProcess.cwd()];
  const mainRoot = mainTree(repo);
  const last = args.int("last") ?? DEFAULT_LAST;
  if (last < 1) return args.die("--last takes a whole number from 1");
  const { rawHead, rawTag, rawTargets, rawBaseline, rawProofs, rawSince, domains } = validateNonEmpty(args);
  const headSha = rawHead === null ? null : resolveHeadSha(repo, rawHead);
  if (rawHead !== null && headSha === null) {
    return args.die(`--head "${rawHead}" did not resolve to a valid commit SHA`);
  }
  if (rawTag !== null && headSha === null) return args.die("--tag requires --head <sha>");
  if (rawTag !== null && !TAG_RE.test(rawTag)) return args.die(`--tag must match vX.Y.Z; got ${rawTag}`);

  const sinceText = rawSince ?? new Date(now - DEFAULT_DAYS * DAY_MS).toISOString().slice(0, 10);
  const sinceMs = parseSinceDate(sinceText);
  if (sinceMs === null) return args.die(`--since must be a valid YYYY-MM-DD date; got ${sinceText}`);

  const runsDir = args.value("runs");
  const offline = runsDir !== null;
  const rawCandidates = rawLocalLogs(runsDir, repo);
  const resolvedTargets = [
    ...new Set(rawTargets.map((entry) => resolveLocalLog(entry, rawCandidates, runsDir))),
  ];
  const targetLogs = dedupeTargetsByOrigin(resolvedTargets);
  const selectedCanaryLogs = [
    ...new Set(rawTargets.map((entry) => resolveProofPath(entry, rawCandidates, runsDir))),
  ];
  const baselineLog = rawBaseline === null ? null : resolveLocalLog(rawBaseline, rawCandidates, runsDir);
  const proofLogs = [...new Set(rawProofs.map((entry) => resolveProofPath(entry, rawCandidates, runsDir)))];

  const full = await loadRuns({ home: runsDir, since: "", repo, localOnly: true }, "unpriced");
  const { kept: uniqueRuns, dropped: dedupedCopies } = dedupeRunsByOrigin(full.runs);
  const regByPath = offline
    ? new Map<string, RegistryRun>()
    : new Map(
        everyRun(repo)
          .filter(isCampaign)
          .map((r) => [canonicalPath(r.path), r]),
      );
  const knownRuns: RegistryRun[] = uniqueRuns.map(
    (run) =>
      regByPath.get(run.logPath) ?? {
        name: run.name,
        tree: dirname(dirname(run.logPath)),
        path: run.logPath,
        end: "comparison.reported",
        seed: run.seeded || existsSync(join(dirname(run.logPath), SEED_FILE)),
        ...(run.host === "here" ? {} : { archived: run.host }),
      },
  );
  const byPath = new Map(uniqueRuns.map((r) => [r.logPath, r]));
  const pinnedPaths = [...new Set([...targetLogs, ...(baselineLog === null ? [] : [baselineLog])])];
  const pinnedEntries = pinnedPaths.map((p) => {
    const existing = byPath.get(p);
    return { run: existing ?? loadPinnedRun(p, repo), outsideArchive: existing === undefined };
  });
  for (const proofPath of proofLogs) {
    if (!existsSync(proofPath)) return args.die(`proof log does not exist: ${proofPath}`);
  }

  const excludedPinned: ExcludedPinned[] = pinnedEntries.flatMap(({ run, outsideArchive }) => {
    const reasons = [
      ...(run.seeded ? ["seeded"] : []),
      ...(outsideArchive ? ["outside discovered archive"] : []),
    ];
    return reasons.length > 0 ? [{ run, reason: reasons.join(", ") }] : [];
  });
  const eligiblePinnedSet = new Set(
    pinnedEntries
      .filter(({ run, outsideArchive }) => !run.seeded && !outsideArchive)
      .map(({ run }) => run.logPath),
  );
  const runs = uniqueRuns.filter(
    (r) =>
      !r.seeded &&
      (eligiblePinnedSet.has(r.logPath) ||
        (r.last >= sinceMs && (domains.length === 0 || domains.includes(r.domain)))),
  );

  const wriRoot = args.value("wri") ?? (offline ? null : join(mainRoot, ".ana", "wri"));
  const defaultBench = join(mainRoot, "data", "bench", "jobbench");
  const benchStore = args.value("bench") ?? (offline ? null : defaultBench);
  const benchNote =
    benchStore === null
      ? "Omitted in offline `--runs` mode (pass `--bench <dir>` to include)."
      : `Unmeasured: no local judged store at ${benchStore}.`;

  console.log(
    renderSnapshot({
      repo,
      runs,
      excludedPinned,
      dedupedCopies,
      allRuns: uniqueRuns,
      aaScope: offline ? `all runs under ${runsDir}` : "full local archive",
      knownRuns,
      rawCandidates,
      skipped: full.skipped,
      offline,
      wriRoot,
      benchStore,
      benchNote,
      targetLogs,
      selectedCanaryLogs,
      baselineLog,
      domains,
      last,
      now,
      headSha,
      tag: rawTag,
      proofLogs,
    }),
  );
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "anti-regression", usage: USAGE, options: OPTIONS, localOnly: true }, main);
}
