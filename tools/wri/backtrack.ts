import { campaignName } from "#skills/main/logs.ts";
import { loadRuns } from "#skills/main/runs.ts";
import type { Run as SummaryRun } from "#skills/main/runs.ts";
import { LOG_FILE } from "#src/kernel/log.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { gitMaybe, mainTree } from "#src/meta/git.ts";
import { dirname, join } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { plural } from "#src/meta/text.ts";
import { receipts } from "#tools/runs/receipt.ts";
import { archiveOf, domainOf } from "#tools/runs/registry.ts";
import { ledgerFiles, OUTSIDE, rowsOf } from "./findings.ts";
import { synthesesByCampaign } from "./index.ts";
import type { SynthesisRef } from "./index.ts";

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly tag: string;
}

type AttentionTier = "direct" | "near" | "mid" | "distant" | "other-setting";
type Direction = "same" | "older" | "newer";

interface Attention {
  readonly gap: number;
  readonly weight: number;
  readonly tier: AttentionTier;
  readonly samePack: boolean;
  readonly direction: Direction;
}

interface Totals {
  readonly activeHours: number;
  readonly promotions: number;
  readonly compared: number;
  readonly confirmed: number;
  readonly reads: number;
  readonly afterWins: number;
  readonly afterLosses: number;
  readonly afterTies: number;
  readonly scored: number;
  readonly room: number;
  readonly controls: number;
  readonly aaSteps: number;
  readonly dollars: number;
  readonly repriced: number | null;
}

export interface BacktrackRun extends Totals {
  readonly name: string;
  readonly domain: string;
  readonly pack: string;
  readonly setting: string;
  readonly commit: string | null;
  readonly releaseTag: string | null;
  readonly releaseLabel: string;
  readonly launched: number;
  readonly live: boolean;
  readonly ending: string;
}

export interface OutsideRef {
  readonly status: string;
  readonly summary: string;
}

interface CohortRow extends Totals {
  readonly releaseLabel: string;
  readonly semver: Semver | null;
  readonly attention: Attention;
  readonly runs: number;
  readonly samePackRuns: number;
  readonly priorPromptRuns: number;
}

interface ExpandedPeer {
  readonly run: BacktrackRun;
  readonly attention: Attention;
  readonly synthesis: SynthesisRef | null;
  readonly outside: OutsideRef | null;
}

interface BacktrackReport {
  readonly domain: string;
  readonly pack: string;
  readonly setting: string;
  readonly targetRelease: string;
  readonly targets: readonly BacktrackRun[];
  readonly cohorts: readonly CohortRow[];
  readonly expanded: readonly ExpandedPeer[];
  readonly midConstraints: readonly {
    readonly releaseLabel: string;
    readonly folder: string;
    readonly constraint: string;
  }[];
  readonly distantCount: number;
  readonly distantReleases: readonly string[];
  readonly otherSettingCount: number;
  readonly newerCount: number;
  readonly deltaLines: readonly string[];
}

interface CohortKey {
  readonly semver: Semver | null;
  readonly pack: string;
  readonly setting: string;
}

interface ReleaseRef {
  readonly tag: string | null;
  readonly label: string;
}

const SEMVER_TAG = /\bv(?<num>\d+)\.(?<num2>\d+)\.(?<num3>\d+)(?:\.\d+)?\b/u;
const DESCRIBED = /^(?<part>v\d[^-]*)-(?<num>\d+)-g[0-9a-f]+$/u;
const RELEASE_TAGS = ["--match", "v[0-9]*", "--exclude", "v*-*", "--exclude", "v*.*.*.*"];
const TIERS: readonly (readonly [number, AttentionTier])[] = [
  [1, "direct"],
  [2, "near"],
  [3, "mid"],
];
const TARGET_ATTENTION: Attention = { gap: 0, weight: 1, tier: "direct", samePack: true, direction: "same" };
const byGap = (a: Attention, b: Attention) => a.gap - b.gap || b.weight - a.weight;
const ratio = (n: number, d: number) =>
  d === 0 ? "0/0" : `${String(n)}/${String(d)} (${((n / d) * 100).toFixed(0)}%)`;
const costPerPromo = (r: Pick<Totals, "promotions" | "dollars" | "repriced">) =>
  r.promotions === 0 ? "-" : `$${String(Math.round((r.repriced ?? r.dollars) / r.promotions))}`;
const hoursPerPromo = (r: Pick<Totals, "promotions" | "activeHours">) =>
  r.promotions === 0 ? "-" : `${(r.activeHours / r.promotions).toFixed(1)}h`;
const promosPer100h = (r: Pick<Totals, "promotions" | "activeHours">) =>
  r.activeHours <= 0 ? "-" : ((r.promotions / r.activeHours) * 100).toFixed(1);
const clip = (s: string, max: number) => {
  const flat = s.replaceAll(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};
const afterTally = (r: Pick<Totals, "afterWins" | "afterLosses" | "afterTies">) =>
  `${String(r.afterWins)}-${String(r.afterLosses)}-${String(r.afterTies)}`;

export function parseReleaseTag(text: string | null | undefined): Semver | null {
  const m = text === null || text === undefined ? null : SEMVER_TAG.exec(text);
  if (m === null) {
    return null;
  }
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return { major, minor, patch, tag: `v${String(major)}.${String(minor)}.${String(patch)}` };
}

export function versionGap(
  target: Semver,
  other: Semver,
): { readonly gap: number; readonly direction: Direction } {
  const order = other.major - target.major || other.minor - target.minor || other.patch - target.patch;
  const direction: Direction = order === 0 ? "same" : order < 0 ? "older" : "newer";
  if (order === 0) {
    return { gap: 0, direction };
  }
  const [maj, min] = [Math.abs(target.major - other.major), Math.abs(target.minor - other.minor)];
  if (maj === 0 && min === 0) {
    return { gap: Math.min(0.95, Math.abs(target.patch - other.patch) * 0.1), direction };
  }
  const tie = direction === "older" ? 0.1 / (1 + other.patch) : 0.1 * (1 - 1 / (1 + other.patch));
  return { gap: maj * 10 + min + tie, direction };
}

const baseSetting = (setting: string): string => setting.replace(/ judged(?:\([^)]*\))?$/u, "");

export function attentionOf(target: CohortKey, other: CohortKey): Attention {
  const samePack = other.pack === target.pack;
  if (baseSetting(other.setting) !== baseSetting(target.setting)) {
    return { gap: Infinity, weight: 0, tier: "other-setting", samePack, direction: "older" };
  }
  const { gap, direction } =
    target.semver !== null && other.semver !== null
      ? versionGap(target.semver, other.semver)
      : { gap: 3, direction: "older" as const };
  const tier: AttentionTier = TIERS.find(([ceil]) => gap < ceil)?.[1] ?? "distant";
  return { gap, weight: (samePack ? 1 : 0.5) / (1 + gap), tier, samePack, direction };
}

function aggregateCohort(
  head: { readonly releaseLabel: string; readonly semver: Semver | null; readonly attention: Attention },
  group: readonly BacktrackRun[],
  targetPack: string,
): CohortRow {
  const sum = (k: Exclude<keyof Totals, "repriced">) => group.reduce((t, r) => t + r[k], 0);
  const samePackRuns = group.filter((r) => r.pack === targetPack).length;
  return {
    ...head,
    runs: group.length,
    samePackRuns,
    priorPromptRuns: group.length - samePackRuns,
    activeHours: sum("activeHours"),
    promotions: sum("promotions"),
    compared: sum("compared"),
    confirmed: sum("confirmed"),
    reads: sum("reads"),
    afterWins: sum("afterWins"),
    afterLosses: sum("afterLosses"),
    afterTies: sum("afterTies"),
    scored: sum("scored"),
    room: sum("room"),
    controls: sum("controls"),
    aaSteps: sum("aaSteps"),
    dollars: sum("dollars"),
    repriced: group.every((r) => r.repriced !== null)
      ? group.reduce((t, r) => t + (r.repriced ?? 0), 0)
      : null,
  };
}

function buildDeltaLines(
  target: CohortRow,
  cohorts: readonly CohortRow[],
  expanded: readonly ExpandedPeer[],
): string[] {
  const near = cohorts.find(
    ({ attention }) => attention.direction === "older" && attention.tier !== "distant",
  );
  if (near === undefined) {
    return ["Nearest prior release: none under this domain and setting (no cross-version delta available)."];
  }
  const constraints = expanded.flatMap(({ run, synthesis }) =>
    run.releaseLabel === near.releaseLabel && synthesis?.constraint !== null && synthesis !== null
      ? [`  - ${run.name}: ${clip(synthesis.constraint, 200)}`]
      : [],
  );
  const lbl = near.releaseLabel;
  return [
    `Nearest prior release: ${lbl} (gap ${near.attention.gap.toFixed(2)}, weight ${near.attention.weight.toFixed(2)}, ${plural(near.runs, "run")}${near.priorPromptRuns > 0 ? `, ${String(near.priorPromptRuns)} prior-prompt` : ""})`,
    `- Supply (validity room): target ${ratio(target.room, target.scored)} vs ${lbl} ${ratio(near.room, near.scored)}`,
    `- Climb (promos/100 active h | promos/comp): target ${promosPer100h(target)} (${ratio(target.promotions, target.compared)}) vs ${lbl} ${promosPer100h(near)} (${ratio(near.promotions, near.compared)})`,
    `- Confirmation (confirmed | written-after): target ${ratio(target.confirmed, target.reads)} | ${afterTally(target)} (${ratio(target.afterWins, target.afterWins + target.afterLosses)}) vs ${lbl} ${ratio(near.confirmed, near.reads)} | ${afterTally(near)} (${ratio(near.afterWins, near.afterWins + near.afterLosses)})`,
    `- Honesty (A/A steps): target ${ratio(target.aaSteps, target.controls)} vs ${lbl} ${ratio(near.aaSteps, near.controls)}`,
    `- Economy ($/promo | active h/promo): target ${costPerPromo(target)} | ${hoursPerPromo(target)} vs ${lbl} ${costPerPromo(near)} | ${hoursPerPromo(near)}`,
    ...(constraints.length > 0 ? [`- Prior binding constraint(s) to re-test (${lbl}):`, ...constraints] : []),
  ];
}

export function buildBacktrack(
  targets: readonly BacktrackRun[],
  peers: readonly BacktrackRun[],
  syntheses: ReadonlyMap<string, SynthesisRef>,
  outside: ReadonlyMap<string, OutsideRef>,
): BacktrackReport {
  const lead = targets[0];
  if (lead === undefined) {
    throw new Error("backtrack requires at least one target campaign");
  }
  const targetNames = new Set(targets.map(({ name }) => name));
  const targetSemver = parseReleaseTag(lead.releaseTag ?? lead.releaseLabel);
  const targetKey: CohortKey = { semver: targetSemver, pack: lead.pack, setting: lead.setting };
  const targetCohort = aggregateCohort(
    { releaseLabel: lead.releaseLabel, semver: targetSemver, attention: TARGET_ATTENTION },
    targets,
    lead.pack,
  );
  const grouped = new Map<string, { semver: Semver | null; attention: Attention; runs: BacktrackRun[] }>();
  const expanded: ExpandedPeer[] = [];
  const distantReleases = new Set<string>();
  let [distantCount, otherSettingCount, newerCount] = [0, 0, 0];
  for (const peer of peers) {
    if (
      peer.domain !== lead.domain ||
      targetNames.has(peer.name) ||
      peer.ending === "environment" ||
      (peer.activeHours === 0 && peer.dollars === 0 && peer.compared === 0 && !peer.live)
    ) {
      continue;
    }
    const semver = parseReleaseTag(peer.releaseTag ?? peer.releaseLabel);
    const attention = attentionOf(targetKey, { semver, pack: peer.pack, setting: peer.setting });
    if (attention.tier === "other-setting") {
      otherSettingCount += 1;
    } else if (attention.direction === "newer") {
      newerCount += 1;
    } else if (attention.tier === "distant") {
      distantCount += 1;
      distantReleases.add(peer.releaseLabel);
    } else {
      const held = grouped.get(peer.releaseLabel);
      if (held === undefined) {
        grouped.set(peer.releaseLabel, { semver, attention, runs: [peer] });
      } else {
        held.runs.push(peer);
        if (attention.weight > held.attention.weight) {
          held.attention = attention;
        }
      }
      if (attention.tier === "direct" || attention.tier === "near") {
        expanded.push({
          run: peer,
          attention,
          synthesis: syntheses.get(peer.name) ?? null,
          outside: outside.get(peer.name) ?? null,
        });
      }
    }
  }
  const cohorts = [...grouped]
    .map(([releaseLabel, { semver, attention, runs }]) =>
      aggregateCohort({ releaseLabel, semver, attention }, runs, lead.pack),
    )
    .toSorted((a, b) => byGap(a.attention, b.attention));
  expanded.sort((a, b) => byGap(a.attention, b.attention) || b.run.launched - a.run.launched);
  const seen = new Set<string>();
  const midConstraints = cohorts
    .filter(({ attention }) => attention.tier === "mid")
    .flatMap(({ releaseLabel }) =>
      (grouped.get(releaseLabel)?.runs ?? []).flatMap((run) => {
        const ref = syntheses.get(run.name);
        if (ref?.constraint === null || ref === undefined || seen.has(ref.folder)) {
          return [];
        }
        seen.add(ref.folder);
        return [{ releaseLabel, folder: ref.folder, constraint: clip(ref.constraint, 200) }];
      }),
    );
  return {
    domain: lead.domain,
    pack: lead.pack,
    setting: lead.setting,
    targetRelease: lead.releaseLabel,
    targets,
    cohorts,
    expanded,
    midConstraints,
    distantCount,
    distantReleases: [...distantReleases].toSorted(compareCodeUnits),
    otherSettingCount,
    newerCount,
    deltaLines: buildDeltaLines(targetCohort, cohorts, expanded),
  };
}

export function formatBacktrack(report: BacktrackReport): string[] {
  const targetRow = aggregateCohort(
    {
      releaseLabel: `TARGET (${report.targetRelease})`,
      semver: parseReleaseTag(report.targetRelease),
      attention: TARGET_ATTENTION,
    },
    report.targets,
    report.pack,
  );
  const cohortLines = [targetRow, ...report.cohorts].map((r) => {
    const note = r.priorPromptRuns > 0 ? ` (${String(r.priorPromptRuns)} prior-prompt)` : "";
    return `| ${r.releaseLabel}${note} | ${r.attention.tier} | ${r.attention.gap.toFixed(2)} | ${r.attention.weight.toFixed(2)} | ${String(r.runs)} | ${r.activeHours.toFixed(1)} | ${String(r.promotions)}/${String(r.compared)} | ${promosPer100h(r)} | ${String(r.confirmed)}/${String(r.reads)} | ${afterTally(r)} | ${String(r.room)}/${String(r.scored)} | ${String(r.aaSteps)}/${String(r.controls)} | ${costPerPromo(r)} |`;
  });
  const expandedRows = report.expanded.map(({ run: r, attention: a, synthesis: s, outside: o }) => {
    const out = o === null ? "none" : `${o.status}${o.summary === "" ? "" : `: ${o.summary}`}`;
    const syn = s === null ? "none" : `\`.ana/wri/${s.folder}/${s.summary}\``;
    return `| ${r.name} | ${r.releaseLabel} | ${r.pack} | ${a.tier} | ${a.weight.toFixed(2)} | ${r.activeHours.toFixed(1)} | ${String(r.promotions)}/${String(r.compared)} | ${String(r.confirmed)}/${String(r.reads)} | ${afterTally(r)} | ${String(r.aaSteps)}/${String(r.controls)} | $${String(Math.round(r.repriced ?? r.dollars))} | ${out} | ${syn} |`;
  });
  const constraints = report.expanded.flatMap(({ run, synthesis }) =>
    synthesis?.constraint !== null && synthesis !== null
      ? [`- ${run.name} (${run.releaseLabel}): ${clip(synthesis.constraint, 200)}`]
      : [],
  );
  const footnotes = [
    report.distantCount > 0
      ? `Distant background (gap >= 3, collapsed): ${plural(report.distantCount, "run")} across ${report.distantReleases.join(", ")}.`
      : "",
    report.otherSettingCount > 0
      ? `Other settings (excluded from causal deltas, AGENTS.md §9): ${plural(report.otherSettingCount, "same-domain run")}.`
      : "",
    report.newerCount > 0
      ? `Newer same-domain runs after ${report.targetRelease}: ${plural(report.newerCount, "run")}.`
      : "",
  ].filter((line) => line !== "");
  return [
    `# Same-domain version backtracking: ${report.domain} (${report.pack})`,
    "",
    `Target release: ${report.targetRelease} · setting: ${report.setting} · targets: ${report.targets.map(({ name }) => name).join(", ")}`,
    "Attention decays monotonically with release-version gap (`weight = promptFactor / (1 + gap)`): `direct` (gap < 1) & `near` (1 <= gap < 2) expand per-run metrics, syntheses & outside reads; `mid` (2 <= gap < 3) rolls up by cohort; `distant` (gap >= 3) collapses to background.",
    "",
    "## Release cohorts (same domain & setting, ordered by smallest version gap)",
    "",
    "| cohort | tier | gap | weight | runs | active h | promos/comps | promos/100h | confirmed | written-after | validity room | A/A | $/promo |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | --- | --- | --- | --- | ---: |",
    ...cohortLines,
    "",
    "## Delta vs nearest prior release",
    "",
    ...report.deltaLines,
    ...(expandedRows.length === 0
      ? []
      : [
          "",
          "## Direct & near runs (gap < 2: high attention)",
          "",
          "| run | release | pack | tier | weight | active h | promos/comps | confirmed | written-after | A/A | $ | outside | synthesis |",
          "| --- | --- | --- | --- | ---: | ---: | --- | --- | --- | --- | ---: | --- | --- |",
          ...expandedRows,
          ...(constraints.length === 0
            ? []
            : ["", "Stored binding constraints (direct & near runs):", ...constraints]),
        ]),
    ...(report.midConstraints.length === 0
      ? []
      : [
          "",
          "## Mid-gap context (2 <= gap < 3: cohort trend only)",
          ...report.midConstraints.map(
            ({ releaseLabel, folder, constraint }) =>
              `- ${releaseLabel} (\`.ana/wri/${folder}/synthesis.md\`): ${constraint}`,
          ),
        ]),
    ...(footnotes.length === 0 ? [] : ["", "## Background & exclusions", "", ...footnotes]),
  ];
}

function parsedDescribe(line: string): ReleaseRef | null {
  const m = DESCRIBED.exec(line.trim());
  return m === null ? null : { tag: m[1] ?? "", label: m[2] === "0" ? (m[1] ?? "") : `after ${m[1] ?? ""}` };
}

function mappedRuns(
  pairs: readonly (readonly [SummaryRun, string | null])[],
  repo: string,
  cache: Map<string, ReleaseRef | null>,
): BacktrackRun[] {
  const withCommits = pairs.map(
    ([run, log]) => [run, log === null ? null : (receipts(log)[0]?.commit ?? null)] as const,
  );
  const todo = [...new Set(withCommits.flatMap(([, c]) => (c !== null && !cache.has(c) ? [c] : [])))];
  if (todo.length > 0) {
    const out = gitMaybe(repo, "describe", "--tags", "--long", ...RELEASE_TAGS, ...todo);
    const lines = out?.trim().split("\n") ?? [];
    if (lines.length === todo.length) {
      for (const [i, commit] of todo.entries()) {
        cache.set(commit, parsedDescribe(lines[i] ?? ""));
      }
    } else {
      for (const commit of todo) {
        const one = gitMaybe(repo, "describe", "--tags", "--long", ...RELEASE_TAGS, commit);
        cache.set(commit, one === null ? null : parsedDescribe(one));
      }
    }
  }
  return withCommits.map(([r, commit]) => {
    const res = commit === null ? null : (cache.get(commit) ?? null);
    return {
      name: r.name,
      domain: domainOf(r.name),
      pack: r.pack,
      setting: r.setting,
      commit,
      releaseTag: res?.tag ?? parseReleaseTag(r.release)?.tag ?? null,
      releaseLabel: res?.label ?? r.release,
      launched: r.launched,
      activeHours: r.active,
      live: r.live,
      promotions: r.promotions.length,
      compared: r.compared,
      confirmed: r.confirmed,
      reads: r.reads,
      afterWins: r.after.wins,
      afterLosses: r.after.losses,
      afterTies: r.after.ties,
      scored: r.scored,
      room: r.room,
      controls: r.controls,
      aaSteps: r.aaSteps,
      dollars: r.dollars,
      repriced: r.repriced,
      ending: r.ending,
    };
  });
}

function outsideDetailsOf(wriRoot: string): Map<string, OutsideRef> {
  const found = new Map<string, OutsideRef>();
  if (!existsSync(wriRoot)) {
    return found;
  }
  for (const path of ledgerFiles(wriRoot, wriRoot, OUTSIDE)) {
    for (const cells of rowsOf(readFileSync(path, "utf8"), "run")) {
      const name = cells[0]?.trim() ?? "";
      if (name === "") {
        continue;
      }
      const fair = (cells[5] ?? "").trim();
      found.set(name, {
        status: /[a-z]+/u.exec((cells.at(-1) ?? "").toLowerCase())?.[0] ?? "unknown",
        summary: fair !== "" && fair !== "none" ? clip(fair, 140) : "",
      });
    }
  }
  return found;
}

async function loadDomainArchive(domain: string, repo: string, cache: Map<string, ReleaseRef | null>) {
  const archive = archiveOf(mainTree(repo));
  if (!existsSync(archive)) {
    return [];
  }
  const loaded = await loadRuns({ home: archive, since: "2026-10-01", names: [domain], repo });
  return mappedRuns(
    loaded.runs
      .filter((r) => domainOf(r.name) === domain)
      .map((r) => {
        const p = join(archive, r.host, r.name, LOG_FILE);
        return [r, existsSync(p) ? p : null] as const;
      }),
    repo,
    cache,
  );
}

export async function backtrackForLogs(logs: readonly string[], repo: string): Promise<string[]> {
  const cache = new Map<string, ReleaseRef | null>();
  const targetPairs: (readonly [SummaryRun, string])[] = [];
  for (const log of logs) {
    const name = campaignName(log);
    const loaded = await loadRuns({ home: dirname(dirname(log)), since: "2020-01-01", names: [name], repo });
    const match = loaded.runs.find((r) => r.name === name);
    if (match !== undefined) {
      targetPairs.push([match, log]);
    }
  }
  const targets = mappedRuns(targetPairs, repo, cache);
  const lead = targets[0];
  if (lead === undefined) {
    return ["history: target campaign log could not be folded (rehearsal or empty)"];
  }
  const wriRoot = join(mainTree(repo), ".ana", "wri");
  const peers = await loadDomainArchive(lead.domain, repo, cache);
  if (peers.every((p) => targets.some((t) => t.name === p.name))) {
    return [
      `# Same-domain version backtracking: ${lead.domain} (${lead.pack})`,
      "",
      `Target release: ${lead.releaseLabel} · setting: ${lead.setting} · targets: ${targets.map(({ name }) => name).join(", ")}`,
      `No older same-domain runs found for domain \`${lead.domain}\` in the archive.`,
    ];
  }
  return formatBacktrack(
    buildBacktrack(targets, peers, synthesesByCampaign(wriRoot), outsideDetailsOf(wriRoot)),
  );
}

export async function backtrackForDomain(domain: string, repo: string): Promise<string[]> {
  const cache = new Map<string, ReleaseRef | null>();
  const wriRoot = join(mainTree(repo), ".ana", "wri");
  const all = await loadDomainArchive(domain, repo, cache);
  const newest = all.at(-1);
  if (newest === undefined) {
    return [`history: no archived runs found for domain \`${domain}\``];
  }
  const targets = all.filter(
    (r) => r.releaseLabel === newest.releaseLabel && r.setting === newest.setting && r.pack === newest.pack,
  );
  return formatBacktrack(
    buildBacktrack(targets, all, synthesesByCampaign(wriRoot), outsideDetailsOf(wriRoot)),
  );
}
