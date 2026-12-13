import { DIGEST } from "#src/campaign/names.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { ownFiles } from "#src/harness/files.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { practiceRan } from "#src/kernel/solves.ts";
import { AGENT_DIR, GUIDE_FILE } from "#src/meta/bundle-layout.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, isAbsolute, join, resolve } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { benchEligibilityOf, benchMinPromo } from "../runs/bench.ts";
import {
  contractFilterFor,
  expectedBenchCondition,
  JOBBENCH_CANONICAL_MAX,
  type PairedBenchArm,
  type PairFilter,
  qualifiedPairsInStore,
  readJudgedStore,
  type SolverTier,
} from "../runs/bench-store.ts";
import { type Bench, benchesForRoot } from "../runs/host-config.ts";
import { domainOf, packOf, recordsHere } from "../runs/registry.ts";
import { type Lane, LANES_FILE, lanesOf } from "./findings.ts";

const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const DOMAIN_EXTENSIONS_DIR = ".wri/domains";
export const DEFAULT_MIN_PROMO = 1;
const MIN_CUSTOM_LANE = 21;
const MAX_CUSTOM_LANE = 99;

const unrecorded = (value: JsonValue | undefined): string => (isString(value) ? value : "unrecorded");

export function writtenIn(state: string): Map<string, string> {
  const { root, paths } = ownFiles(state);
  const found = new Map(paths.map((p) => [p, join(root, p)]));
  if (existsSync(join(state, GUIDE_PATH))) {
    found.set("guide", join(state, GUIDE_PATH));
  }
  return found;
}

export function keptStates(statesDir: string): string[] {
  return existsSync(statesDir)
    ? readdirSync(statesDir)
        .filter((e) => DIGEST.test(e))
        .toSorted()
    : [];
}

export function diffOf(
  parent: string,
  version: string,
  filesOf: (state: string) => ReadonlyMap<string, string> = writtenIn,
): string[] {
  const old = existsSync(parent) ? filesOf(parent) : new Map<string, string>();
  const fresh = filesOf(version);
  const link = (file: string | undefined) =>
    file !== undefined && lstatSync(file).isSymbolicLink() ? `-> ${readlinkSync(file)}` : null;
  return [...new Set([...old.keys(), ...fresh.keys()])].toSorted().flatMap((path) => {
    const [before, after] = [link(old.get(path)), link(fresh.get(path))];
    if (before !== null || after !== null) {
      return before === after
        ? []
        : [
            `--- parent/${path}`,
            `+++ version/${path}`,
            ...(before === null ? [] : [`-${before}`]),
            ...(after === null ? [] : [`+${after}`]),
          ];
    }
    const { stdout } = runSync([
      "diff",
      "-U1",
      "--label",
      `parent/${path}`,
      "--label",
      `version/${path}`,
      old.get(path) ?? "/dev/null",
      fresh.get(path) ?? "/dev/null",
    ]);
    const text = decodeOutput(stdout).trimEnd();
    return text === "" ? [] : text.split("\n");
  });
}

export function madeOf(events: readonly LogEvent[], digest: string, starter: string) {
  const version = eventsOf(events, "harness.version").find(({ event: { data } }) => data.version === digest)
    ?.event.data;
  if (isString(version?.parent)) {
    const note = isString(version.note) ? `${version.note.split(/\s+/u).length}-word note` : "no note";
    return {
      made: `session ${unrecorded(version.session)} from ${version.parent.slice(0, 8)}, ${note}`,
      parent: version.parent,
    };
  }
  const imported = eventsOf(events, "harness.imported").find(({ event: { data } }) => data.harness === digest)
    ?.event.data;
  if (imported !== undefined) {
    return { made: `imported from ${unrecorded(imported.from)}`, parent: null };
  }
  const checkpoint = eventsOf(events, "build.checkpoint").find(
    ({ event: { data } }) => data.harness === digest,
  );
  if (checkpoint !== undefined) {
    const { session } = checkpoint.event.data;
    const before = eventsOf(events, ["build.checkpoint", "build.started"]).filter(
      ({ index, event: { data } }) => index < checkpoint.index && data.session === session,
    );
    const parent =
      before.findLast(({ event }) => event.kind === "build.checkpoint")?.event.data.harness ??
      before.findLast(({ event }) => event.kind === "build.started")?.event.data.parent;
    if (isString(parent)) {
      return { made: `checkpoint of session ${unrecorded(session)} from ${parent.slice(0, 8)}`, parent };
    }
  }
  if (digest === starter) {
    return { made: "the Starter Built Harness as this checkout writes it", parent: null };
  }
  if (practiceRan(events).some(({ under }) => under.harness === digest)) {
    return { made: "a state its Builder practised and never froze", parent: null };
  }
  return {
    made: "no record of its making: a stored sweep's harness, a starter of another checkout, or a programs-of control",
    parent: null,
  };
}

interface PairedArm {
  readonly arm: string;
  readonly baselineArm: string;
  readonly builtTier: SolverTier;
  readonly baselineTier: SolverTier;
  readonly harness: string;
  readonly runtime: string;
  readonly tasks: number;
}

export interface DomainReadiness {
  readonly campaign: string;
  readonly log: string;
  readonly pack: string;
  readonly domain: string;
  readonly promotions: number;
  readonly minPromo: number;
  readonly meetsMinPromo: boolean;
  readonly evalsActive: boolean;
  readonly promotedDigests: readonly string[];
  readonly bench: Bench | null;
  readonly inferredBench: string | null;
  readonly store: string | null;
  readonly pairedArm: PairedArm | null;
  readonly qualifiedPair: PairedBenchArm | null;
  readonly diagnosticArm: PairedArm | null;
  readonly extensionDirs: readonly string[];
  readonly customLanes: readonly Lane[];
  readonly ablationNeeded: boolean;
  readonly ablationCommand: string | null;
}

interface ReadinessOptions {
  readonly campaign: string;
  readonly log: string;
  readonly events: readonly LogEvent[];
  readonly repo: string;
  readonly minPromo?: number | undefined;
  readonly benchName?: string | undefined;
  readonly armName?: string | undefined;
  readonly withEvals?: boolean | undefined;
  readonly benches?: readonly Bench[] | undefined;
  readonly extensionsRoot?: string | undefined;
  readonly storeOverride?: string | undefined;
}

export const packMatches = (pack: string, pattern: string): boolean =>
  pack === pattern || pack.startsWith(`${pattern}-`);

function readDomainConfig(dir: string) {
  const file = join(dir, "config.json");
  if (!existsSync(file)) {
    return {};
  }
  const raw = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  if (raw === null) {
    throw new Error(`${file}: expected a JSON object`);
  }
  const { minPromo, bench, store } = raw;
  if (minPromo !== undefined && (!isNumber(minPromo) || !Number.isSafeInteger(minPromo) || minPromo < 0)) {
    throw new Error(`${file}: minPromo takes a non-negative integer`);
  }
  if (bench !== undefined && (!isString(bench) || bench === "")) {
    throw new Error(`${file}: bench takes a non-empty string`);
  }
  if (store !== undefined && (!isString(store) || store === "")) {
    throw new Error(`${file}: store takes a non-empty string`);
  }
  return {
    ...keyIfDefined("minPromo", minPromo),
    ...keyIfDefined("bench", bench),
    ...keyIfDefined("store", store),
  };
}

function readCustomLanes(dir: string, seen: Set<number>): Lane[] {
  const file = join(dir, LANES_FILE);
  if (!existsSync(file)) {
    return [];
  }
  const parsed = lanesOf(readFileSync(file, "utf8"));
  for (const lane of parsed) {
    if (lane.number < MIN_CUSTOM_LANE || lane.number > MAX_CUSTOM_LANE) {
      throw new Error(
        `${file}: lane ${String(lane.number)} must use a 2-digit number in ${String(MIN_CUSTOM_LANE)}–${String(MAX_CUSTOM_LANE)}`,
      );
    }
    if (seen.has(lane.number)) {
      throw new Error(`${file}: duplicate custom lane ${String(lane.number)}`);
    }
    seen.add(lane.number);
  }
  return parsed;
}

function selectQualifiedPair(
  store: string,
  promotedDigests: readonly string[],
  explicitArm?: string,
  filter?: PairFilter | readonly string[],
): PairedBenchArm | null {
  const latestDigest = promotedDigests.at(-1);
  if (explicitArm === undefined && latestDigest === undefined) return null;
  const resolvedFilter: PairFilter = Array.isArray(filter)
    ? contractFilterFor(undefined, { requiredTasks: filter })
    : { requireSameRuntime: true, ...filter };
  const query: PairFilter =
    explicitArm === undefined
      ? { ...resolvedFilter, harness: latestDigest }
      : { requireSameRuntime: true, arm: explicitArm };
  const matches = qualifiedPairsInStore(store, query);
  matches.sort(
    (a, b) =>
      Number(b.runtime.startsWith("pi-durable")) - Number(a.runtime.startsWith("pi-durable")) ||
      b.sharedTasks.length - a.sharedTasks.length ||
      Number(b.baselineTier === "bareSolver") - Number(a.baselineTier === "bareSolver") ||
      a.arm.localeCompare(b.arm),
  );
  return matches[0] ?? null;
}

const toPairedSummary = (p: PairedBenchArm | null): PairedArm | null =>
  p === null
    ? null
    : {
        arm: p.arm,
        baselineArm: p.baselineArm,
        builtTier: p.builtTier,
        baselineTier: p.baselineTier,
        harness: p.harness,
        runtime: p.runtime,
        tasks: p.sharedTasks.length,
      };

export function findPairedArm(
  store: string,
  promotedDigests: readonly string[],
  explicitArm?: string,
  filter?: PairFilter | readonly string[],
): PairedArm | null {
  return toPairedSummary(selectQualifiedPair(store, promotedDigests, explicitArm, filter));
}

export function domainReadinessOf(options: ReadinessOptions): DomainReadiness {
  const { campaign, log, events, repo } = options;
  const [pack, domain] = [packOf(campaign), domainOf(campaign)];
  const extRoot = options.extensionsRoot ?? join(mainTree(repo), DOMAIN_EXTENSIONS_DIR);
  const extensionDirs = [...new Set([domain, pack])].map((n) => join(extRoot, n)).filter(existsSync);
  const seen = new Set<number>();
  const mergedConfig: { minPromo?: number; bench?: string; store?: string } = {};
  const customLanes: Lane[] = [];
  for (const dir of extensionDirs) {
    Object.assign(mergedConfig, readDomainConfig(dir));
    customLanes.push(...readCustomLanes(dir, seen));
  }
  const wantedBench = options.benchName ?? mergedConfig.bench;
  const availableBenches = options.benches ?? benchesForRoot(repo);
  const bench =
    availableBenches.find((b) =>
      wantedBench === undefined ? b.packs.some((p) => packMatches(pack, p)) : b.name === wantedBench,
    ) ?? null;
  if (wantedBench !== undefined && bench === null) {
    throw new Error(`no benchmark named '${wantedBench}' in EVAL_RUNNER`);
  }
  const rawStore =
    options.storeOverride ?? mergedConfig.store ?? (bench === null ? null : recordsHere(bench));
  const store =
    rawStore === null ? null : isAbsolute(rawStore) ? rawStore : resolve(dirname(extRoot), rawStore);
  const hasStore = store !== null && existsSync(store);
  const inferredBench =
    bench !== null
      ? bench.name
      : domain === "jobstat" ||
          packMatches(pack, "jobstat") ||
          (hasStore && readJudgedStore(store).some((rec) => JOBBENCH_CANONICAL_MAX.has(rec.task)))
        ? "jobbench"
        : undefined;
  const minPromo =
    options.minPromo ??
    mergedConfig.minPromo ??
    (bench !== null
      ? benchMinPromo(bench)
      : inferredBench === "jobbench"
        ? benchMinPromo({ name: "jobbench" })
        : DEFAULT_MIN_PROMO);
  const eligibility = benchEligibilityOf(events, minPromo);
  const promotedDigests = [...eligibility.retained];
  const promotions = promotedDigests.length;
  const meetsMinPromo = promotions >= minPromo;
  const contract = contractFilterFor(inferredBench, {
    expectedRuntime:
      inferredBench === "jobbench" || (openingOf(events)?.solver ?? null) !== null
        ? expectedBenchCondition(events)
        : undefined,
  });
  const campaignContract =
    inferredBench === "jobbench" ? { ...contract, expectedCampaign: campaign } : contract;
  const canScore =
    eligibility.pending.length === 0 &&
    (eligibility.eligible || options.withEvals === true || minPromo === 0);
  const qualifiedPair =
    hasStore && canScore
      ? ((options.armName !== undefined
          ? selectQualifiedPair(store, promotedDigests, undefined, {
              ...campaignContract,
              arm: options.armName,
            })
          : null) ?? selectQualifiedPair(store, promotedDigests, undefined, campaignContract))
      : null;
  const pairedArm = toPairedSummary(qualifiedPair);
  const explicitMatch =
    hasStore && options.armName !== undefined ? findPairedArm(store, promotedDigests, options.armName) : null;
  const diagnosticArm = explicitMatch !== null && explicitMatch.arm !== pairedArm?.arm ? explicitMatch : null;
  const ablationNeeded =
    (bench !== null || inferredBench !== undefined) && eligibility.eligible && qualifiedPair === null;
  return {
    campaign,
    log,
    pack,
    domain,
    promotions,
    minPromo,
    meetsMinPromo,
    evalsActive: meetsMinPromo || options.withEvals === true,
    promotedDigests,
    bench,
    inferredBench: inferredBench ?? null,
    store,
    pairedArm,
    qualifiedPair,
    diagnosticArm,
    extensionDirs,
    customLanes,
    ablationNeeded,
    ablationCommand: ablationNeeded ? `bun run runs bench ${campaign}` : null,
  };
}

export function formatDomainCheck(r: DomainReadiness): string {
  const benchLine =
    r.bench !== null
      ? `${r.bench.name} (store: ${r.store ?? "none"})`
      : r.inferredBench !== null
        ? `${r.inferredBench} (inferred; unconfigured in EVAL_RUNNER, store: ${r.store ?? "none"})`
        : "none configured in EVAL_RUNNER";
  return [
    `campaign: ${r.campaign}`,
    `domain: ${r.domain} (pack: ${r.pack})`,
    `promotions: ${String(r.promotions)} (minPromo: ${String(r.minPromo)} — ${r.meetsMinPromo ? "met" : "below threshold"})`,
    `benchmark: ${benchLine}`,
    `paired external arm: ${r.pairedArm === null ? "none found" : `${r.pairedArm.arm} (${r.pairedArm.builtTier}) vs ${r.pairedArm.baselineArm} (${r.pairedArm.baselineTier}, ${r.pairedArm.runtime}, harness ${r.pairedArm.harness.slice(0, 8)}, ${String(r.pairedArm.tasks)} tasks)`}`,
    ...(r.diagnosticArm === null
      ? []
      : [
          `diagnostic external arm (non-qualifying): ${r.diagnosticArm.arm} (${r.diagnosticArm.builtTier}) vs ${r.diagnosticArm.baselineArm} (${r.diagnosticArm.baselineTier}, ${r.diagnosticArm.runtime}, harness ${r.diagnosticArm.harness.slice(0, 8)}, ${String(r.diagnosticArm.tasks)} tasks)`,
        ]),
    `domain extensions: ${r.extensionDirs.length === 0 ? `none (optional gitignored path: ${DOMAIN_EXTENSIONS_DIR}/${r.domain}/)` : r.extensionDirs.join(", ")}`,
    `custom lanes active: ${r.customLanes.map((l) => `${String(l.number)} (${l.title})`).join(", ") || "none"}`,
    ...(r.ablationCommand === null ? [] : [`next (ablate first): ${r.ablationCommand}`]),
  ].join("\n");
}
