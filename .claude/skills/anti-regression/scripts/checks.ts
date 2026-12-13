import { campaignName, canonicalPath, type Found, isInsideRoot } from "#skills/main/logs.ts";
import { formatTally, MISSING } from "#skills/main/print.ts";
import { runFromEvents, totalActiveHours } from "#skills/main/runs.ts";
import { summed } from "#skills/main/stats.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { isAblationPaused } from "#src/campaign/signal.ts";
import { eventsOf, LOG_FILE, read } from "#src/kernel/log.ts";
import { endingOf } from "#src/kernel/reports.ts";
import { existsSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { asString, isBoolean, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { type BenchRecord, isCut, pairedArmsOf, uniformRuntime } from "#tools/runs/bench.ts";
import {
  armRubricKey,
  BARE_HARNESS_DIGEST,
  baselineRecordProvenanceOk,
  CANONICAL_HARNESS_DIGEST,
  hasValidBuiltProvenance,
  isScoredBenchOutcome,
  JOBBENCH_CANONICAL,
  JOBBENCH_TASKS,
  localExportProvenanceMatches,
  lockMatchesRecords,
  NATIVE_RUNTIME,
  pairLocksConsistent,
  pairRubricKey,
  readConditionLockSnapshot,
  readJudgedStoreSnapshot,
  registeredBlindConfirmSides,
  shortInstrumentTag,
  standaloneArmExportOk,
  withheldConfirmationFor,
} from "#tools/runs/bench-store.ts";
import { parseReceiptTimestamp, receipts } from "#tools/runs/receipt.ts";
import { campaignOriginKey, domainOf, HERE } from "#tools/runs/registry.ts";
import { inspectRunIntegrity } from "#tools/runtime/release-proof.ts";
import { findingsIn, reportCoverageFaults, vettingFaults } from "#tools/wri/findings.ts";
import { investigationEntries, REPORTS, SYNTHESIS, VETTING } from "#tools/wri/index.ts";
import { baselineBand, tallyPaired } from "#tools/wri/regressions.ts";

const FAMILIES = ["claude", "openai-codex"] as const;
const HEX_SHA = /^[0-9a-f]{7,40}$/iu;

const JOBBENCH_FAIR_FIVE = JOBBENCH_CANONICAL.slice(0, 5).map(([task]) => task);
const JOBBENCH_FIRST_TASK = [JOBBENCH_CANONICAL[5][0]] as const;
const JOBBENCH_OUTSIDE_PAIR = JOBBENCH_CANONICAL.slice(6).map(([task]) => task);
const JOBBENCH_ALL_EIGHT = JOBBENCH_TASKS;
const CANONICAL_MAX = new Map<string, number>(JOBBENCH_CANONICAL);

export interface PartScore {
  readonly built: number;
  readonly base: number;
  readonly max: number;
}

const isCleanDirty = (dirty: unknown): boolean => isBoolean(dirty) && !dirty;
const isValidSha = (commit: unknown): commit is string => isString(commit) && HEX_SHA.test(commit);

function safeReceipts(logPath: string) {
  try {
    return receipts(logPath);
  } catch {
    return null;
  }
}

export function commitsOf(logPath: string): string[] {
  const list = safeReceipts(logPath);
  if (list === null) return [];
  return [...new Set(list.flatMap(({ commit }) => (isValidSha(commit) ? [commit.slice(0, 9)] : [])))];
}

export const formatCommits = (commits: readonly string[]): string =>
  commits.length === 0 ? MISSING : commits.join(", ");

const toLogFile = (candidate: string): string =>
  existsSync(candidate) && statSync(candidate).isDirectory() ? join(candidate, LOG_FILE) : candidate;

export function wilsonPct(part: number, whole: number): string {
  if (whole === 0) return MISSING;
  const [z, p] = [1.959963984540054, part / whole];
  const z2 = z * z;
  const denom = 1 + z2 / whole;
  const center = (p + z2 / (2 * whole)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * whole)) / whole)) / denom;
  const lo = Math.max(0, center - half) * 100;
  const hi = Math.min(1, center + half) * 100;
  return `${(100 * p).toFixed(1)}% [${lo.toFixed(0)}–${hi.toFixed(0)}%]`;
}

function pickLocalCopy(matches: readonly Found[], offline: boolean): Found | null {
  if (matches.length === 1 && matches[0] !== undefined) return matches[0];
  if (offline || matches.length === 0) return null;
  const live = matches.filter((m) => m.archived === undefined);
  if (live.length === 1 && live[0] !== undefined) return live[0];
  if (live.length > 1) return null;
  const own = matches.filter((m) => m.archived === HERE);
  return own.length === 1 && own[0] !== undefined ? own[0] : null;
}

function checkContainment(path: string, arg: string, offlineRoot: string | null): string {
  const canon = canonicalPath(path);
  if (offlineRoot !== null && !isInsideRoot(canon, offlineRoot)) {
    throw new Error(`"${arg}" lies outside --runs root ${offlineRoot}`);
  }
  return canon;
}

export function resolveLocalLog(
  arg: string,
  candidates: readonly Found[],
  offlineRoot: string | null = null,
): string {
  if (arg.trim() === "") throw new Error("log selector must not be empty");
  const direct = toLogFile(arg);
  if (existsSync(direct)) return checkContainment(direct, arg, offlineRoot);
  const exact = candidates.filter(({ name }) => name === arg);
  if (exact.length > 0) {
    const chosen = pickLocalCopy(exact, offlineRoot !== null);
    if (chosen !== null) return checkContainment(chosen.path, arg, offlineRoot);
    throw new Error(
      `"${arg}" matched ${String(exact.length)} exact logs: ${exact.map((c) => c.path).join(", ")}`,
    );
  }
  const partial = candidates.filter(({ name }) => name.includes(arg));
  if (partial.length > 0) {
    const uniqueNames = [...new Set(partial.map(({ name }) => name))];
    if (uniqueNames.length === 1) {
      const chosen = pickLocalCopy(partial, offlineRoot !== null);
      if (chosen !== null) return checkContainment(chosen.path, arg, offlineRoot);
    }
    const shown = partial
      .slice(0, 6)
      .map(({ name, archived }) => (archived === undefined ? name : `${name}@${archived}`))
      .join(", ");
    const more = partial.length > 6 ? ` (+${String(partial.length - 6)} more)` : "";
    throw new Error(
      `"${arg}" is ambiguous (${String(partial.length)} matches: ${shown}${more}); pass an exact campaign name or path`,
    );
  }
  throw new Error(`"${arg}" not found locally; fetch it first or pass an explicit path`);
}

export function zeroAaBound(controls: number): string {
  if (controls === 0) return "0/0";
  const pct = (1 - 0.05 ** (1 / controls)) * 100;
  if (pct < 0.1) return `0/${String(controls)} (< 0.1%)`;
  const roundedUp = Math.min(100, Math.ceil(pct * 10 - 1e-12) / 10);
  return `0/${String(controls)} (<= ${roundedUp.toFixed(1)}%)`;
}

export function originKeyOf(logPath: string): string | null {
  const open = eventsOf(read(canonicalPath(logPath)), "campaign.opened")[0];
  if (open === undefined) return null;
  return campaignOriginKey(open.event.at, asString(open.event.data.project));
}

export function domainConflictOf(run: {
  readonly domain: string;
  readonly openingProject: string | null;
}): string | null {
  if (run.openingProject === null) return null;
  const openDomain = domainOf(run.openingProject);
  return openDomain === run.domain
    ? null
    : `name domain "${run.domain}" differs from opening project "${run.openingProject}"`;
}

export function provenanceFaults(role: string, logPath: string): string[] {
  const list = safeReceipts(logPath);
  if (list === null) return [`${role} has malformed launch receipt`];
  if (list.length === 0) return [`${role} has no launch receipts (unverified provenance)`];
  const commits = new Set<string>();
  for (const one of list) {
    if (!isCleanDirty(one.dirty)) return [`${role} has dirty or unverified launch receipt`];
    if (!isValidSha(one.commit)) return [`${role} has invalid receipt commit`];
    if (parseReceiptTimestamp(one.at) === null) return [`${role} has invalid receipt timestamp`];
    commits.add(one.commit);
  }
  return commits.size > 1 ? [`${role} spans ${String(commits.size)} commits`] : [];
}

export function matchedActiveComparison(targetPath: string, baselinePath: string, repo: string) {
  const [tPath, bPath] = [canonicalPath(targetPath), canonicalPath(baselinePath)];
  if (!existsSync(tPath) || !existsSync(bPath)) {
    throw new Error("matched comparison requires both logs to exist on disk");
  }
  if (tPath === bPath) {
    throw new Error(
      `matched comparison requires two distinct logs (both resolved to ${campaignName(tPath)})`,
    );
  }
  const [targetEvents, baseEvents] = [read(tPath), read(bPath)];
  const [tOpen, bOpen] = [
    eventsOf(targetEvents, "campaign.opened")[0],
    eventsOf(baseEvents, "campaign.opened")[0],
  ];
  if (tOpen === undefined || bOpen === undefined) {
    throw new Error("matched comparison requires non-empty logs with campaign.opened");
  }
  if (tOpen.event.at === bOpen.event.at && tOpen.event.data.project === bOpen.event.data.project) {
    throw new Error(
      `matched comparison requires two independent campaigns (both share opening ${tOpen.event.at})`,
    );
  }
  const horizonHours = Math.min(totalActiveHours(targetEvents), totalActiveHours(baseEvents));
  if (horizonHours <= 0) {
    throw new Error(`matched comparison requires positive active hours (got ${horizonHours.toFixed(2)} h)`);
  }
  const target = runFromEvents({ name: campaignName(tPath), path: tPath }, targetEvents, repo, {
    activeAge: horizonHours,
  });
  const baseline = runFromEvents({ name: campaignName(bPath), path: bPath }, baseEvents, repo, {
    activeAge: horizonHours,
  });
  if (target === null || baseline === null) {
    throw new Error("matched comparison refuses rehearsed (faux/*) campaigns");
  }
  const [targetConflict, baseConflict] = [domainConflictOf(target), domainConflictOf(baseline)];
  const projectMismatch =
    target.openingProject !== null &&
    baseline.openingProject !== null &&
    domainOf(target.openingProject) !== domainOf(baseline.openingProject);
  const ineligibleReasons = [
    ...(target.domain === baseline.domain ? [] : [`domain differs (${target.domain} vs ${baseline.domain})`]),
    ...(targetConflict === null ? [] : [`target ${targetConflict}`]),
    ...(baseConflict === null ? [] : [`baseline ${baseConflict}`]),
    ...(projectMismatch
      ? [`opening project differs (${target.openingProject ?? "?"} vs ${baseline.openingProject ?? "?"})`]
      : []),
    ...(target.solverFamily === "unknown" || baseline.solverFamily === "unknown"
      ? [`solver family unknown (${target.solverFamily} vs ${baseline.solverFamily})`]
      : target.solverFamily === baseline.solverFamily
        ? []
        : [`solver family differs (${target.solverFamily} vs ${baseline.solverFamily})`]),
    ...(!target.hasSetting || !baseline.hasSetting
      ? [`setting unrecorded (${target.setting} vs ${baseline.setting})`]
      : target.setting === baseline.setting
        ? []
        : [`setting differs (${target.setting} vs ${baseline.setting})`]),
    ...(target.seeded ? [`target ${target.name} is seeded`] : []),
    ...(baseline.seeded ? [`baseline ${baseline.name} is seeded`] : []),
    ...provenanceFaults("target", tPath),
    ...provenanceFaults("baseline", bPath),
  ];
  const comparable = ineligibleReasons.length === 0;
  const [tSat, bSat] = [target.saturation, baseline.saturation];
  const saturationDeltaPp =
    comparable && tSat.total > 0 && bSat.total > 0
      ? (100 * tSat.saturated) / tSat.total - (100 * bSat.saturated) / bSat.total
      : null;
  return {
    horizonHours,
    target,
    baseline,
    comparable,
    ineligibleReasons,
    saturationDeltaPp,
  };
}

export function recentSyntheses(wriRoot: string, heldRuns: readonly Found[], limit = 5, offline = false) {
  const byName = Map.groupBy(heldRuns, (run) => run.name);
  const resolveWriLog = (log: string): string | null => {
    if (!offline && existsSync(log)) return canonicalPath(log);
    const matches = byName.get(campaignName(log)) ?? [];
    return pickLocalCopy(matches, offline)?.path ?? null;
  };
  return investigationEntries(wriRoot)
    .filter((entry) => entry.summary === SYNTHESIS)
    .slice(0, limit)
    .map((entry) => {
      const domains = [...new Set(entry.campaigns.map(domainOf))].toSorted(compareCodeUnits);
      const noLogs = entry.logs.length === 0;
      let unresolved = 0;
      const commitSet = new Set<string>();
      for (const log of entry.logs) {
        const resolved = resolveWriLog(log);
        if (resolved === null) {
          unresolved += 1;
          continue;
        }
        const list = safeReceipts(resolved);
        if (list === null || list.length === 0 || list.some((r) => !isValidSha(r.commit))) {
          unresolved += 1;
          for (const sha of commitsOf(resolved)) commitSet.add(sha);
          continue;
        }
        for (const r of list) commitSet.add(r.commit.slice(0, 9));
      }
      const vetPath = join(wriRoot, entry.folder, VETTING);
      const repPath = join(wriRoot, entry.folder, REPORTS);
      const vetExists = existsSync(vetPath);
      const repExists = existsSync(repPath);
      const vetText = vetExists ? readFileSync(vetPath, "utf8") : "";
      const repText = repExists ? readFileSync(repPath, "utf8") : "";
      const findings = vetExists ? findingsIn(vetText) : [];
      const vetFaults = vetExists
        ? [
            ...(!repExists
              ? ["missing reports.md (lane coverage unverified)"]
              : reportCoverageFaults(repText)),
            ...(findings.length === 0 ? ["no vetting findings rows"] : []),
            ...vettingFaults(vetText, repText),
          ]
        : [];
      const vettingState: "valid" | "invalid" | "unvetted" = !vetExists
        ? "unvetted"
        : vetFaults.length === 0
          ? "valid"
          : "invalid";
      const confirmed = findings.filter(({ verdict }) => verdict === "confirmed");
      return {
        folder: entry.folder,
        date: entry.date ?? "undated",
        domains,
        commits: [...commitSet].toSorted(compareCodeUnits),
        noLogs,
        unresolved,
        constraint: entry.constraint ?? "no binding constraint section",
        vettingState,
        vetFaults,
        confirmed: confirmed.length,
        carry: confirmed.filter(({ fate }) => fate === "carry").length,
        operator: confirmed.filter(({ fate }) => fate === "operator").length,
        urgent: confirmed.filter(
          ({ importance, fate }) =>
            (importance === "I0" || importance === "I1") && (fate === "carry" || fate === "operator"),
        ),
        source: `${entry.folder}/${SYNTHESIS}`,
      };
    });
}

function partitionSum(
  built: readonly BenchRecord[],
  base: readonly BenchRecord[],
  tasks: readonly string[],
): PartScore | null {
  if (tasks.length === 0) return null;
  const [bMap, aMap] = [new Map(built.map((r) => [r.task, r])), new Map(base.map((r) => [r.task, r]))];
  let [bSum, aSum, max] = [0, 0, 0];
  for (const task of tasks) {
    const [b, a] = [bMap.get(task), aMap.get(task)];
    if (b === undefined || a === undefined || b.total !== a.total) return null;
    [bSum, aSum, max] = [bSum + b.points, aSum + a.points, max + b.total];
  }
  return { built: bSum, base: aSum, max };
}

function canonicalEightFaults(records: readonly BenchRecord[], role: string): string[] {
  const unique = new Set(records.map((r) => r.task));
  const extra = [...unique].filter((t) => !CANONICAL_MAX.has(t));
  const missing = JOBBENCH_ALL_EIGHT.filter((t) => !unique.has(t));
  const wrongScale = records.filter((r) => {
    const want = CANONICAL_MAX.get(r.task);
    return want !== undefined && r.total !== want;
  });
  return [
    ...(records.length !== unique.size ? [`${role} duplicate tasks`] : []),
    ...(extra.length > 0 ? [`${role} +${String(extra.length)} extra task(s)`] : []),
    ...(missing.length > 0
      ? [`${role} incomplete ${String(JOBBENCH_ALL_EIGHT.length - missing.length)}/8`]
      : []),
    ...(wrongScale.length > 0 ? [`${role} non-canonical task maxima`] : []),
    ...(records.some((r) => !Number.isFinite(r.points) || r.points < 0 || r.points > r.total)
      ? [`${role} out-of-range points`]
      : []),
    ...(records.some((r) => !r.cutKnown) ? [`${role} missing cut field`] : []),
    ...(records.some((r) => !r.deliveredKnown) ? [`${role} missing delivered flag`] : []),
    ...(records.some((r) => r.deliveredKnown && !isScoredBenchOutcome(r)) ? [`${role} undelivered`] : []),
    ...(records.some((r) => !r.peekedKnown) ? [`${role} missing peeked field`] : []),
    ...(records.some((r) => r.peekedCount > 0) ? [`${role} PEEKED`] : []),
  ];
}

function bareStatsOf(
  store: string,
  byArm: ReadonlyMap<string, readonly BenchRecord[]>,
  fileCounts: ReadonlyMap<string, number>,
  runtime: string,
  rubricKey: string | null,
) {
  const totals: number[] = [];
  const excludedBare: string[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b))) {
    if (!own.every((r) => r.tier === "bareSolver")) continue;
    if (uniformRuntime(own) !== runtime) continue;
    const lock = readConditionLockSnapshot(store, arm);
    const armKey = armRubricKey(own, lock, JOBBENCH_ALL_EIGHT);
    if (rubricKey !== null && armKey !== null && armKey !== rubricKey) continue;
    const faults = [
      ...canonicalEightFaults(own, "bareSolver"),
      ...((fileCounts.get(arm) ?? 0) !== own.length ? ["bareSolver unreadable/corrupt judged file(s)"] : []),
      ...(own.some(
        (r) =>
          !r.scoreValid ||
          !r.fileMatchesTask ||
          !r.labelValid ||
          !r.buildValid ||
          !r.solveUsdKnown ||
          !r.judgeUsdKnown,
      )
        ? ["bareSolver invalid score, filename, label, build, or unknown spend"]
        : []),
      ...(!standaloneArmExportOk(store, arm, own, lock !== null)
        ? ["bareSolver export provenance mismatch"]
        : []),
      ...(own.some(
        (r) =>
          !baselineRecordProvenanceOk(r, {
            tier: "bareSolver",
            hasLock: lock !== null,
            requireCanonicalNative: true,
          }),
      )
        ? ["unverified bareSolver baseline provenance"]
        : []),
      ...(!lockMatchesRecords(lock, arm, own, JOBBENCH_ALL_EIGHT)
        ? ["mismatched or corrupt condition/rubric lock"]
        : []),
      ...(armKey === null ? ["inconsistent rubric hashes"] : []),
    ];
    if (faults.length > 0) {
      excludedBare.push(`${arm} (${faults.join(", ")})`);
      continue;
    }
    totals.push(own.reduce((sum, r) => sum + r.points, 0));
  }
  const band = baselineBand(totals);
  return {
    bareCount: band.k,
    bareMean: band.mean,
    bareSd: band.sd,
    bareSe: band.se,
    bareRange: band.range,
    bareLowerBound: band.lower,
    excludedBare,
  };
}

function pairExclusionFaults(
  store: string,
  p: ReturnType<typeof pairedArmsOf>[number],
  ownBuilt: readonly BenchRecord[],
  ownBase: readonly BenchRecord[],
  fileCounts: ReadonlyMap<string, number>,
): string[] {
  const badDigest = ownBuilt.some(
    (r) => !CANONICAL_HARNESS_DIGEST.test(r.harness) || r.harness === BARE_HARNESS_DIGEST,
  );
  const digests = new Set(ownBuilt.map((r) => r.harness));
  const both = [...ownBuilt, ...ownBase];
  return [
    ...canonicalEightFaults(ownBuilt, "built"),
    ...canonicalEightFaults(ownBase, "baseline"),
    ...(p.droppedBaselineTasks.length > 0 ? [`${String(p.droppedBaselineTasks.length)} dropped`] : []),
    ...(badDigest || digests.size !== 1 ? ["invalid/mixed/missing harness digest"] : []),
    ...(!hasValidBuiltProvenance(ownBuilt) ? ["missing or non-campaign built provenance"] : []),
    ...(!p.validRecords ? ["invalid/mismatched records or mixed baseline digest"] : []),
    ...(!p.baselineProvenanceValid ? ["unverified bareSolver baseline provenance"] : []),
    ...(!pairLocksConsistent(store, p) || pairRubricKey(store, p) === null
      ? ["mismatched, incomplete, or corrupt condition/rubric lock"]
      : []),
    ...(!localExportProvenanceMatches(store, p) ? ["mismatched export or build provenance"] : []),
    ...((fileCounts.get(p.arm) ?? 0) !== ownBuilt.length ||
    (fileCounts.get(p.baselineArm) ?? 0) !== ownBase.length
      ? ["unreadable or corrupt judged file(s)"]
      : []),
    ...(both.some((r) => !r.labelValid) ? ["invalid or mismatched rollout label"] : []),
    ...(both.some((r) => !r.solveUsdKnown || !r.judgeUsdKnown) ? ["unknown solve or judge spend"] : []),
  ];
}

export function jobBenchOverview(store: string) {
  const { records: rawRecords, fileCounts } = readJudgedStoreSnapshot(store);
  const withheld = registeredBlindConfirmSides(store);
  const records = rawRecords.filter((rec) => withheldConfirmationFor(withheld, rec.arm) === undefined);
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs = pairedArmsOf(records, { requireValid: false });
  const mixedArms = [...byArm.entries()]
    .filter(([, own]) => own.some((r) => r.tier === "builtSolver") && uniformRuntime(own) === null)
    .map(([arm]) => `${arm} (mixed runtime/judge)`);
  const isNativeBare = (p: (typeof pairs)[number]) =>
    NATIVE_RUNTIME.test(p.runtime) && p.runtime === p.baselineRuntime && p.baselineTier === "bareSolver";
  const nativePairs = pairs.filter(isNativeBare);
  const otherPairs = pairs
    .filter((p) => !isNativeBare(p))
    .map((p) => {
      const reason =
        p.runtime !== p.baselineRuntime
          ? `${p.runtime} vs ${p.baselineRuntime}`
          : p.baselineTier !== "bareSolver"
            ? p.baselineTier
            : `non-native ${p.runtime}`;
      return `${p.arm} (${reason})`;
    });
  const validRubricOf = (p: (typeof nativePairs)[number]): string | null =>
    pairLocksConsistent(store, p) ? pairRubricKey(store, p) : null;
  const defaultRubricByRt = new Map<string, string>();
  for (const p of nativePairs) {
    const rKey = validRubricOf(p);
    if (rKey !== null && !defaultRubricByRt.has(p.runtime)) defaultRubricByRt.set(p.runtime, rKey);
  }
  const strataByKey = Map.groupBy(
    nativePairs,
    (p) => `${p.runtime}\0${validRubricOf(p) ?? defaultRubricByRt.get(p.runtime) ?? "invalid"}`,
  );
  const rubricCountByRuntime = new Map<string, number>();
  for (const key of strataByKey.keys()) {
    const rt = key.split("\0")[0] ?? "";
    rubricCountByRuntime.set(rt, (rubricCountByRuntime.get(rt) ?? 0) + 1);
  }
  const strata = [...strataByKey.entries()]
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, stratum]) => {
      const [runtime = "", rKey = ""] = key.split("\0");
      const stratumRubricKey = rKey === "invalid" ? null : rKey;
      const clean: typeof stratum = [];
      const excluded: string[] = [];
      for (const p of stratum) {
        const faults = pairExclusionFaults(
          store,
          p,
          byArm.get(p.arm) ?? [],
          byArm.get(p.baselineArm) ?? [],
          fileCounts,
        );
        if (faults.length > 0) excluded.push(`${p.arm} (${faults.join(", ")})`);
        else clean.push(p);
      }
      const uncutTasks = JOBBENCH_FAIR_FIVE.filter(
        (task) =>
          clean.length > 0 &&
          clean.every((p) => ![...p.built, ...p.baseline].some((r) => r.task === task && isCut(r))),
      );
      const rows = clean.map((p) => {
        const t = tallyPaired(p.built, p.baseline);
        return {
          arm: p.arm,
          harness: p.harness.slice(0, 8),
          all: partitionSum(p.built, p.baseline, JOBBENCH_ALL_EIGHT),
          fair: partitionSum(p.built, p.baseline, JOBBENCH_FAIR_FIVE),
          uncut: partitionSum(p.built, p.baseline, uncutTasks),
          first: partitionSum(p.built, p.baseline, JOBBENCH_FIRST_TASK),
          outside: partitionSum(p.built, p.baseline, JOBBENCH_OUTSIDE_PAIR),
          tally: `${String(t.wins)}-${String(t.losses)}-${String(t.ties)}`,
          cuts: `${String(p.built.filter(isCut).length)}/${String(p.baseline.filter(isCut).length)}`,
          pairUsd: [...p.built, ...p.baseline].reduce((s, r) => s + r.solveUsd + r.judgeUsd, 0),
        };
      });
      const bare = bareStatsOf(store, byArm, fileCounts, runtime, stratumRubricKey);
      const multiRubric = (rubricCountByRuntime.get(runtime) ?? 0) > 1;
      const rubricTag =
        stratumRubricKey === null
          ? " [invalid-rubrics]"
          : stratumRubricKey === "legacy"
            ? " [legacy-rubrics]"
            : ` [rubrics ${shortInstrumentTag(stratumRubricKey)}]`;
      return {
        runtime: multiRubric ? `${runtime}${rubricTag}` : runtime,
        ...bare,
        uncutTasks,
        rows,
        excluded: [...excluded, ...bare.excludedBare],
      };
    });
  return { strata, excluded: [...mixedArms, ...otherPairs] };
}

function validateBufferCanary(name: string, path: string, headSha: string) {
  let checked: ReturnType<typeof inspectRunIntegrity>;
  try {
    checked = inspectRunIntegrity(path, headSha);
  } catch (error) {
    return { ok: false as const, reason: `unreadable receipt or log (${errorMessage(error)})` };
  }
  if ("reason" in checked) {
    return { ok: false as const, reason: checked.reason.replace(`${path}: `, "") };
  }
  const { events, opening, family, current, controls, reads } = checked;
  if (opening.project === null || domainOf(opening.project) !== "buffer") {
    return {
      ok: false as const,
      reason: `opening project "${opening.project ?? "none"}" is not buffer`,
    };
  }
  const settled = endingOf(events) !== null || isAblationPaused(events);
  if (!settled) return { ok: false as const, reason: "unsettled (no campaign.ended or ablation pause)" };
  if (current.size === 0) return { ok: false as const, reason: "0 scored comparisons" };
  const after = summed(reads.map(({ cohorts }) => cohorts["post-promotion"].whole));
  const confirmed = reads.filter(({ confirmed: ok }) => ok).length;
  const powered = controls.filter((c) => c.able).length;
  return {
    ok: true as const,
    family,
    summary: `${name} (${String(current.size)} comp, ${String(confirmed)}/${String(reads.length)} (${wilsonPct(confirmed, reads.length)}) confirmed, after ${formatTally(after)}, A/A ${zeroAaBound(powered)})`,
  };
}

function openingProjectOf(path: string): string | null {
  try {
    return openingOf(read(path))?.project ?? null;
  } catch {
    return null;
  }
}

export function bufferCanaryStatus(
  headSha: string,
  candidates: readonly { readonly name: string; readonly path: string }[],
  selectedTargets: readonly string[] = [],
) {
  const shortSha = headSha.slice(0, 9);
  const selectedLines = selectedTargets.map((targetPath) => {
    const name = campaignName(targetPath);
    const res = validateBufferCanary(name, targetPath, headSha);
    return res.ok
      ? `ok · selected Buffer canary (${res.family}) at ${shortSha}: ${res.summary}`
      : `selected-canary-rejected · ${name}: ${res.reason}`;
  });
  const byFamily = new Map<string, string[]>(FAMILIES.map((f) => [f, []]));
  const rejected: string[] = [];
  const selectedSet = new Set(selectedTargets);
  for (const { name, path } of candidates) {
    if (!existsSync(path)) continue;
    const launches = safeReceipts(path);
    if (launches === null) {
      if (domainOf(name) === "buffer" && !selectedSet.has(path)) {
        rejected.push(`${name}: malformed launch receipt`);
      }
      continue;
    }
    if (launches.length === 0 || !launches.every((r) => r.commit === headSha)) continue;
    const namedBuffer = domainOf(name) === "buffer" || selectedSet.has(path);
    if (!namedBuffer) {
      const project = openingProjectOf(path);
      if (project === null || domainOf(project) !== "buffer") continue;
    }
    const res = validateBufferCanary(name, path, headSha);
    if (!res.ok) {
      if (!selectedSet.has(path)) rejected.push(`${name}: ${res.reason}`);
      continue;
    }
    const list = byFamily.get(res.family) ?? [];
    if (!list.includes(res.summary)) list.push(res.summary);
    byFamily.set(res.family, list);
  }
  const orderedFamilies = [
    ...FAMILIES,
    ...[...byFamily.keys()].filter((f) => !FAMILIES.some((one) => one === f)).toSorted(compareCodeUnits),
  ];
  const lines = orderedFamilies.map((family) => {
    const own = byFamily.get(family) ?? [];
    return own.length > 0
      ? {
          family,
          ok: true,
          line: `ok · Buffer release canary (${family}) at ${shortSha}: present — ${own.join("; ")}`,
        }
      : {
          family,
          ok: false,
          line: `attention · Buffer release canary (${family}) at ${shortSha}: missing settled measurement-valid Buffer run (recommended before tagging on shared solver/scoring changes)`,
        };
  });
  return { lines, selectedLines, rejected };
}
