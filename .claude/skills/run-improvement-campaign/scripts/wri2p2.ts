#!/usr/bin/env bun
/**
 * WRI2P2 iteration driver (`run-improvement-campaign/SKILL.md`): reads campaign logs and
 * investigation ledgers and prints one actionable step at a time; it never pauses, launches or
 * merges. Supports `due [<part>...] [--days 2]`, `open <name>[,<name>...] [--out <dir>]`,
 * `next <dir>`, and `ledger <dir>`.
 */
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { campaignName, lastAt } from "#skills/main/logs.ts";
import { HOUR_MS } from "#src/meta/clock.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, mainTree } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { runSync } from "#src/meta/subprocess.ts";
import { CODE_TREES } from "#tools/campaign/campaign.ts";
import { envRunsFile } from "#tools/runs/host-config.ts";
import { lastLaunch, stillRunning } from "#tools/runs/receipt.ts";
import {
  domainOf,
  HERE,
  isCampaign,
  logEvents,
  processes,
  promptOpeningOf,
  type Run,
  type Running,
  readable,
  readNamed,
  waiters,
  wholeLines,
} from "#tools/runs/registry.ts";
import {
  clockTurns,
  DRIVER,
  openingCommand,
  type Progress,
  progressOf,
  TRIGGER_AT,
  triggerOf,
} from "#tools/runs/summary.ts";
import {
  carriedIn,
  carryOf,
  confirmedIn,
  cycleViewOf,
  droppedOf,
  idsOf,
  launchForks,
  ledgerFiles,
  ledgerOf,
  madeBy,
  missingRecordSections,
  names,
  noPullOf,
  notDoneOf,
  OUTSIDE,
  outsideOf,
  pendingOutsideReads,
  predictionFiles,
  predictionOf,
  pullsOf,
  RECORD,
  recordStep,
  rowsOf,
  sectionOf,
  stillMissingOf,
  tablesOf,
  unresolvedOf,
  vettingFaults,
} from "#tools/wri/findings.ts";
import { INVESTIGATION, REPORTS, SHARED, SYNTHESIS, VETTING, WRI } from "#tools/wri/index.ts";
import { blankSections } from "#tools/wri/investigation.ts";

const MARKER = "iteration.json";
const PLAN = "plan.md";
const PROTOCOL = 2;
const DEVIATIONS = "deviations.md";
const FORKS = "forks";
const BREAKER = { runs: 2, comparisons: 6 } as const;
const USAGE = `usage: bun ${DRIVER} [due] [<part> ...] [--days 2] | open <name>[,<name>] [--out <dir>] | next <dir> | ledger <dir>`;
const OPTIONS = { days: "int", out: "abs" } as const;
const STEP = /^step: (?<name>[a-z]+)(?: · (?<rest>.*))?$/u;
const QUIET = new Set(["", "run", "kept", "waits", "done"]);
const OPPOSED =
  '"## Intentionally opposed" with at least one line ("none" counts): what stays missing on purpose, each as a trade-off, what leaving it out buys, what it costs and why';

type Row = Progress & { readonly name: string; readonly host: string };

interface Standing {
  readonly row: Row;
  readonly opened: number;
  readonly last: number;
  readonly commit: string | null;
  readonly dir: string | null;
  readonly step: readonly string[];
}

interface Gate {
  readonly step: string;
  readonly keys: readonly string[];
  readonly owed: () => readonly string[] | null;
}

interface Known {
  readonly root?: string;
  readonly campaigns?: readonly string[];
  readonly lengthOf?: (run: string) => number | null;
  readonly promotionsOf?: (run: string) => number | null;
}
type Where = Required<Known> & { readonly dir: string };

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const marked = (dir: string) => existsSync(join(dir, MARKER));
const fixed = (dir: string) =>
  marked(dir) && (parseJsonAs<{ protocol?: number }>(read(join(dir, MARKER))).protocol ?? 1) >= PROTOCOL;

function runsOf(dir: string): string[] {
  const { logs, log } = parseJsonAs<{ logs?: string[]; log?: string }>(read(join(dir, INVESTIGATION)));
  return (logs ?? (log === undefined ? [] : [log])).map(campaignName);
}

function investigations(root: string): { dir: string; names: string[] }[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((entry) => existsSync(join(root, entry, INVESTIGATION)))
    .map((entry) => join(root, entry))
    .map((dir) => ({ dir, iteration: Number(marked(dir)), at: statSync(join(dir, INVESTIGATION)).mtimeMs }))
    .toSorted((one, other) => other.iteration - one.iteration || other.at - one.at)
    .map(({ dir }) => ({ dir, names: runsOf(dir) }));
}

const manifests = (dir: string) => readdirSync(dir).filter((file) => /^launch(-\d+)*\.json$/u.test(file));

const sessionsIn = (dir: string) =>
  manifests(dir).flatMap(
    (file) =>
      parseJsonAs<{ sessions: { name: string; task: string; ownedPaths?: string[] }[] }>(
        read(join(dir, file)),
      ).sessions,
  );

const hasInlineOutcomes = (predictions: string) =>
  tablesOf(predictions).some(({ header }) => header[0] === "id" && header.includes("outcome"));

function outcomesTextFor(path: string, run: string, predictions: string): string {
  if (path === "") return "";
  const beside = join(dirname(path), `outcomes-${run}.md`);
  if (existsSync(beside)) return read(beside);
  return hasInlineOutcomes(predictions) ? predictions : "";
}

function ledgersOf(root: string, dir: string, name: string) {
  const path = predictionOf(root, dir, name) ?? "";
  const predictions = read(path);
  return { name, predictions, outcomes: outcomesTextFor(path, name, predictions) };
}

function outcomesOwed({ root, dir, lengthOf }: Where, run: string, path: string): string[] | null {
  const predictions = read(path);
  const beside = path === "" ? "" : join(dirname(path), `outcomes-${run}.md`);
  const target = existsSync(beside) || !hasInlineOutcomes(predictions) ? beside : path;
  const ledgers = { predictions, outcomes: outcomesTextFor(path, run, predictions), events: lengthOf(run) };
  const parts = unresolvedOf(ledgers, outsideOf(root, dir).get(run), path);
  return parts.length === 0 ? null : [`${target}: ${parts.join("; ")}`];
}

function carryOwed({ root }: Where, run: string, path: string): string[] | null {
  const parents = investigations(root)
    .filter(({ dir }) => madeBy(read(join(dir, PLAN)), read(join(dir, DEVIATIONS)), run))
    .flatMap(({ dir, names: runs }) => {
      const plan = read(join(dir, PLAN));
      return runs.map((name) => ({ ...ledgersOf(root, dir, name), plan }));
    });
  const { missing } = carryOf(read(path), parents);
  return missing.length === 0
    ? null
    : [
        `the "## Carried" section of ${path} names ${missing.join(", ")}: each id the iteration that made this fork did not hold or retire under "## Intentionally opposed"`,
      ];
}

function planOwed({ root, dir }: Where, plan: string, forks: readonly string[]): string[] | null {
  const taken = [...forks.map((fork) => read(predictionOf(root, dir, fork) ?? "")), ...notDoneOf(plan)].join(
    "\n",
  );
  const absent = idsOf(plan).filter((id) => !names(taken, id));
  return absent.length === 0
    ? null
    : [
        `${join(dir, PLAN)} predicts ${absent.join(", ")}, which no fork's predictions file names: write each into a fork's predictions file, or under the plan's "## Not done" with why no run reads it`,
      ];
}

function runGates(where: Where, run: string, group: readonly string[] = []): Gate[] {
  const gate = (step: string, owed: (predictions: string) => readonly string[] | null): Gate => ({
    step,
    keys: [`${step}:${run}`, step, ...group],
    owed: () => {
      const found = predictionFiles(where.root, where.dir, run);
      return found.length > 1
        ? [`predictions for ${run} exist in ${found.join(" and ")}: keep one`]
        : owed(found[0] ?? "");
    },
  });
  return [
    gate("predictions", (path) => {
      const absent = `${run} has no predictions file: write ${join(where.root, "predictions", `${run}.md`)} (marked written after launch)`;
      const empty = `${path} holds no table whose first column is "id"`;
      return path !== "" && idsOf(read(path)).length > 0 ? null : [path === "" ? absent : empty];
    }),
    gate("outcomes", (path) => outcomesOwed(where, run, path)),
    gate("carry", (path) => carryOwed(where, run, path)),
  ];
}

function outsideGate({ root, dir, promotionsOf }: Where, run: string): Gate[] {
  if (!run.startsWith("jobstat") || promotionsOf(run) === 0) return [];
  const owed = `${run} has no row in ${OUTSIDE}: evaluate its newest promoted reference on JobBench via runs bench (run-improvement-campaign/references/outside.md) and record scored, skipped (no promotion), or owed`;
  return [
    {
      step: "outside",
      keys: [`outside:${run}`, "outside"],
      owed: () => (outsideOf(root, dir).has(run) ? null : [owed]),
    },
  ];
}

function unvetted({ root, dir }: Where, runs: readonly string[]): string[] | null {
  const text = read(join(dir, VETTING));
  const ids = runs.map((run) => [run, idsOf(read(predictionOf(root, dir, run) ?? ""))] as const);
  const shared = (id: string) => ids.filter(([, theirs]) => theirs.includes(id)).length > 1;
  const absent = ids.flatMap(([run, theirs]) =>
    theirs
      .filter((id) => !names(text, `${run}:${id}`) && (shared(id) || !names(text, id)))
      .map((id) => `${run}:${id}`),
  );
  return absent.length === 0
    ? null
    : [
        `${join(dir, VETTING)} has no row for ${absent.join(", ")}: backtrack every prediction first, an id two runs share as <run>:<id>`,
      ];
}

function unanswered({ root, dir }: Where, runs: readonly string[]): string[] | null {
  const text = read(join(dir, PLAN));
  const absent = confirmedIn(read(join(dir, VETTING))).filter((token) => !names(text, token));
  const opposed = (of: string) => (sectionOf(of, "Intentionally opposed") ?? []).length > 0;
  const kept =
    opposed(text) ||
    (runs.length > 0 &&
      runs.every((run) => opposed(read(ledgerOf(root, dir, `still-missing-${run}.md`) ?? ""))));
  const parts = [absent.length > 0 ? `name ${absent.join(", ")}` : "", kept ? "" : `add ${OPPOSED}`].filter(
    (part) => part !== "",
  );
  return parts.length === 0 ? null : [`${join(dir, PLAN)}: ${parts.join("; ")}`];
}

function gatesOf(where: Where): Gate[] {
  const { dir } = where;
  const at = (file: string) => join(dir, file);
  const wri = (verb: string, more = "") => `  bun ${WRI} ${verb} --out ${dir}${more}`;
  const gate = (step: string, owed: Gate["owed"]): Gate => ({ step, keys: [step], owed });
  const present = (step: string, file: string, ...owed: string[]) =>
    gate(step, () => (existsSync(at(file)) ? null : owed));
  const only = (gates: Gate[]): Gate[] => (marked(dir) ? gates : []);
  const runs = runsOf(dir);
  const plan = read(at(PLAN));
  const deviations = read(at(DEVIATIONS));
  const pulls = pullsOf(plan);
  const topPull = pulls.at(-1);
  const noPull = topPull === undefined && noPullOf(plan);
  const forks = [...new Set([...where.campaigns, ...launchForks(deviations)])].filter((name) =>
    madeBy(plan, deviations, name),
  );
  const owing = marked(dir) && (fixed(dir) || !existsSync(at(SYNTHESIS)));
  const record = recordStep(owing ? missingRecordSections(read(at(RECORD)), runs).length : 0, dir);
  const unread = () => pendingOutsideReads(outsideOf(where.root, dir), [...runs, ...forks]);
  return [
    gate("instruct", () => {
      const blank = blankSections(read(at(SHARED)));
      return blank.length === 0
        ? null
        : [`write ${blank.map((heading) => `"${heading}"`).join(", ")} in ${at(SHARED)}`];
    }),
    gate("lanes", () => (manifests(dir).length > 0 ? null : ["", wri("lanes")])),
    gate("reports", () => {
      const owed = sessionsIn(dir).filter(
        ({ ownedPaths = [] }) => ownedPaths.length === 0 || ownedPaths.some((path) => !existsSync(path)),
      );
      return owed.length === 0
        ? null
        : [
            `${String(owed.length)} lane session(s) owe a report; hand each its line to a wri-lane agent, all in one message`,
            ...owed.map(({ name, task }) => `  ${name}: ${task}`),
            ...record,
          ];
    }),
    gate("record", () => (record.length === 0 ? null : record)),
    present(
      "synthesise",
      SYNTHESIS,
      "collect, render the prompt, and hand it to one session that writes synthesis.md",
      `${wri("collect")} && bun ${WRI} synthesis --out ${dir}`,
    ),
    ...only(runs.flatMap((run) => [...runGates(where, run), ...outsideGate(where, run)])),
    present(
      "vet",
      VETTING,
      `recount each finding of ${at(SYNTHESIS)} into ${at(VETTING)}, predictions first`,
    ),
    ...only([
      gate("vet", () => unvetted(where, runs)),
      gate("vet", () => {
        const faults = fixed(dir) ? vettingFaults(read(at(VETTING)), read(at(REPORTS))) : [];
        return faults.length === 0 ? null : [`${at(VETTING)}: ${faults.join("; ")}`];
      }),
    ]),
    present("plan", PLAN, `keep-or-revert verdict plus 1-2 urgent compartment overhaul plan in ${at(PLAN)}`),
    ...only([gate("plan", () => unanswered(where, runs))]),
    gate("implement", () =>
      topPull !== undefined || noPull
        ? null
        : [
            `land 1-2 stacked compartment PR(s) (or revert PR) at stack top and name them in plan.md as "Pull request: #N" / "Pull requests: #A, #B" (or "Pull request: none — <reason>")`,
          ],
    ),
    ...(noPull
      ? []
      : [
          gate("launch", () =>
            forks.length > 0
              ? null
              : topPull === undefined
                ? [
                    `implement step was passed without a pull request number; record launch forks in ${DEVIATIONS}`,
                  ]
                : [
                    `dry-run, write ${join(where.root, "predictions", "<run>.md")} with precondition-free keep-or-revert bars, then fork at #${String(topPull)}'s head with --ablation`,
                    `  bun run runs fresh <pack> --ablation --at <#${String(topPull)} head> --as forkedPR${String(topPull)} --yes`,
                  ],
          ),
          ...only(
            forks.flatMap((fork) => runGates(where, fork, [FORKS]).filter(({ step }) => step !== "outcomes")),
          ),
          ...only([{ step: "carry", keys: ["carry:plan"], owed: () => planOwed(where, plan, forks) }]),
        ]),
    {
      step: "done",
      keys: [],
      owed: () => [
        noPull
          ? "no code change (see plan.md)"
          : `${pulls.map((num) => `#${String(num)}`).join(", ")} measured by ${forks.join(", ")}`,
        ...unread(),
      ],
    },
  ];
}

export function nextOf(dir: string, known: Known = {}): string[] {
  if (!existsSync(join(dir, INVESTIGATION))) return [`step: open · no investigation in ${dir}`];
  const { root = dirname(dir), campaigns = [], lengthOf = () => null, promotionsOf = () => null } = known;
  const deviated = new Map(
    rowsOf(read(join(dir, DEVIATIONS)), "step").map(([step = "", reason = ""]) => [step, reason] as const),
  );
  const passed = new Set<string>();
  for (const { step, keys, owed } of gatesOf({ root, campaigns, lengthOf, promotionsOf, dir })) {
    const lines = owed();
    if (lines === null) continue;
    const key = keys.find((each) => (deviated.get(each) ?? "") !== "");
    if (key === undefined) {
      const [rest = "", ...more] = lines;
      return [`step: ${step}${rest === "" ? "" : ` · ${rest}`}`, ...more, ...passed];
    }
    passed.add(`deviated: ${key === step ? (keys[0] ?? key) : key} · ${deviated.get(key) ?? ""}`);
  }
  return [...passed];
}

function logMetricsIn(among: readonly Run[], running: () => readonly Running[] = processes) {
  const lengths = new Map<string, number | null>();
  const promos = new Map<string, number | null>();
  let looked: readonly Running[] | undefined;
  const readMetrics = (name: string) => {
    if (lengths.has(name)) return;
    const run = among.find((each) => isCampaign(each) && each.name === name);
    looked ??= running();
    if (run === undefined) {
      lengths.set(name, null);
      promos.set(name, null);
      return;
    }
    const text = wholeLines(run.path);
    lengths.set(name, stillRunning(run, looked) ? null : text.split("\n").length - 1);
    const promoted = (text.match(/"kind":"harness\.promoted"/gu) ?? []).length;
    const reverted = (text.match(/"kind":"harness\.reverted"/gu) ?? []).length;
    promos.set(name, Math.max(0, promoted - reverted));
  };
  return {
    lengthOf: (name: string) => {
      readMetrics(name);
      return lengths.get(name) ?? null;
    },
    promotionsOf: (name: string) => {
      readMetrics(name);
      return promos.get(name) ?? null;
    },
  };
}

const wriRoot = (repo: string) => join(mainTree(repo), ".ana", "wri");

const knownIn = (repo: string, known: readonly Run[], running: () => readonly Running[] = processes) => {
  let looked: readonly Running[] | undefined;
  const once = () => (looked ??= running());
  const metrics = logMetricsIn(known, once);
  return {
    root: wriRoot(repo),
    campaigns: known.filter(isCampaign).map(({ name }) => name),
    ...metrics,
    liveOf: (name: string) =>
      known.some((run) => isCampaign(run) && run.name === name && stillRunning(run, once())),
  };
};

function held<T>(path: string, reader: (path: string) => T): T | null {
  try {
    return reader(path);
  } catch (cause) {
    if (existsSync(path)) throw cause;
    return null;
  }
}

const movedIn = (
  known: readonly Run[],
  running: readonly Running[],
  now: number,
  days: number,
  parts: readonly string[] = [],
) =>
  known
    .filter((run) => isCampaign(run) && run.seed !== true && !run.name.startsWith("test-"))
    .filter((run) => parts.length === 0 || parts.some((part) => run.name.includes(part)))
    .flatMap((run) => {
      const last = held(run.path, lastAt);
      const live = stillRunning(run, running);
      const moved = last !== null && (live || now - Date.parse(last) < days * 24 * HOUR_MS);
      return moved ? [{ run, live }] : [];
    });

export const deferredBy = (
  deviations: readonly string[],
  name: string,
  trigger: string,
  promotions = 0,
): string | null =>
  deviations
    .flatMap((text) => rowsOf(text, "step"))
    .find(
      ([step, reason = ""]) =>
        step === `pause:${name}` && reason !== "" && (promotions === 0 || reason.includes(trigger)),
    )?.[1] ?? null;

export function openingOf(
  row: {
    readonly name: string;
    readonly host: string;
    readonly live: boolean;
    readonly promotions?: number;
    readonly ablationPaused?: boolean;
  },
  trigger: string | null,
  running: readonly Running[],
  kept: string | null = null,
  turns: string | null = null,
): string[] {
  if (trigger === null) {
    return [row.live && turns !== null ? `step: run · its clock trigger turns at ${turns}` : "step: run"];
  }
  const rested = !row.live || row.ablationPaused === true;
  const command = `  ${openingCommand({ name: row.name, live: !rested }, row.host === HERE ? "" : `on ${row.host} `)}`;
  if (rested) return [`step: open · ${trigger}`, command];
  const waiting = waiters(row.name, running);
  const holders = running.filter(({ pid }) => waiting.includes(pid));
  if (holders.some(({ args }) => args.includes("pause"))) {
    return [`step: waits · ${trigger}; its pause after the next comparison is armed`];
  }
  if (kept !== null) return [`step: kept · ${trigger}`, `deviated: pause:${row.name} · ${kept}`];
  const [moving] = holders;
  const promos = row.promotions ?? 0;
  const ceiling = TRIGGER_AT.ceilingPromotions;
  if (moving !== undefined) {
    return [
      `step: pause · ${trigger}; a continue --after of it waits in process ${String(moving.pid)} and starts it again, so no pause is armed and one is refused while it waits`,
      command,
    ];
  }
  if (promos >= TRIGGER_AT.firstPromotion && promos < ceiling) {
    return [
      `step: decide · ${trigger}; backtrack predictions — pause after the next comparison if enough evidence, or log pause:${row.name} naming "${trigger}" in deviations.md to continue (up to ${String(ceiling)})`,
      command,
    ];
  }
  const note =
    promos >= ceiling
      ? `ceiling reached (${String(ceiling)} promotions) — the investigation opens once the run stops after its next comparison`
      : "the investigation opens once the run stops after its next comparison";
  return [`step: pause · ${trigger}; ${note}`, command];
}

interface PromptRecord {
  readonly name: string;
  readonly opened: number;
  readonly promotions: number;
  readonly promptHash: string | null;
}

export function promptDriftWarnings(runs: readonly PromptRecord[]): string[] {
  const byDomain = Map.groupBy(
    runs.filter(({ promptHash }) => promptHash !== null),
    ({ name }) => domainOf(name),
  );
  return [...byDomain.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([domain, items]) => {
      const ordered = items.toSorted((one, other) => other.opened - one.opened);
      const [latest] = ordered;
      const anchor = ordered.find(({ promotions }) => promotions > 0);
      if (latest === undefined || anchor === undefined || latest.promptHash === anchor.promptHash) return [];
      return [
        `prompt-drift · ${domain} · ${latest.name} prompt ${(latest.promptHash ?? "").slice(0, 10)} differs from newest promoted run ${anchor.name} (${(anchor.promptHash ?? "").slice(0, 10)}): verify intended change before launching`,
      ];
    });
}

function promptDriftIn(known: readonly Run[], domains: ReadonlySet<string>): string[] {
  if (domains.size === 0) return [];
  const candidates = known.filter(
    (run) =>
      isCampaign(run) &&
      run.seed !== true &&
      !run.name.startsWith("test-") &&
      !run.name.startsWith("sim-") &&
      domains.has(domainOf(run.name)),
  );
  const { promotionsOf } = logMetricsIn(candidates, () => []);
  const byDomain = Map.groupBy(
    candidates.flatMap((run) => {
      const head = held(run.path, promptOpeningOf);
      return head === null ? [] : [{ name: run.name, ...head }];
    }),
    ({ name }) => domainOf(name),
  );
  const records: PromptRecord[] = [];
  for (const items of byDomain.values()) {
    for (const item of items.toSorted((one, other) => other.opened - one.opened)) {
      const promotions = promotionsOf(item.name) ?? 0;
      records.push({ ...item, promotions });
      if (promotions > 0) break;
    }
  }
  return promptDriftWarnings(records);
}

export function domainBreakers(standing: readonly Pick<Standing, "row" | "opened">[]): string[] {
  const byDomain = new Map<string, Pick<Standing, "row" | "opened">[]>();
  for (const item of standing) {
    const rested = !item.row.live || item.row.ablationPaused === true;
    const clean = item.row.ending !== "environment" && item.row.ending !== "exam";
    if (!rested || !clean || item.row.compared === 0) continue;
    const domain = domainOf(item.row.name);
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), item]);
  }
  const lines: string[] = [];
  for (const [domain, items] of byDomain) {
    const ordered = items.toSorted((one, other) => other.opened - one.opened);
    let streak = 0;
    let comparisons = 0;
    for (const { row } of ordered) {
      if (row.promotions > 0) break;
      streak += 1;
      comparisons += row.compared;
    }
    if (streak >= BREAKER.runs && comparisons >= BREAKER.comparisons) {
      lines.push(
        `breaker · ${domain} · 0 promotions across newest ${String(streak)} finished runs (${String(comparisons)} comparisons): halt launches until structural overhaul or §3 decision`,
      );
    }
  }
  return lines;
}

function standings(args: CommandArgs, repo: string, known: readonly Run[], parts = args.positionals) {
  const now = Date.now();
  const days = args.int("days") ?? 2;
  const running = processes();
  const iteration = knownIn(repo, known, () => running);
  const folders = investigations(iteration.root);
  const deviationPaths = new Set([
    ...folders.map(({ dir }) => join(dir, DEVIATIONS)),
    ...ledgerFiles(iteration.root, iteration.root, DEVIATIONS),
  ]);
  const deviations = [...deviationPaths].map((path) => read(path));
  const all = movedIn(known, running, now, days, parts).flatMap(({ run, live }): Standing[] => {
    const events = held(run.path, logEvents);
    if (events === null) return [];
    const row = progressOf({ name: run.name, host: run.archived ?? HERE, live }, events, now);
    const folder = folders.find(({ names: seen }) => seen.includes(row.name));
    const trigger = triggerOf(row);
    const step =
      folder === undefined
        ? openingOf(
            row,
            trigger,
            running,
            deferredBy(deviations, row.name, trigger ?? "", row.promotions),
            clockTurns(row, now),
          )
        : nextOf(folder.dir, iteration);
    const commit = lastLaunch(run.path)?.commit ?? null;
    const opened = Date.parse(events[0]?.at ?? "");
    return [
      {
        row,
        opened: Number.isNaN(opened) ? 0 : opened,
        last: Date.parse(events.at(-1)?.at ?? ""),
        commit,
        dir: folder?.dir ?? null,
        step,
      },
    ];
  });
  const shown = all.filter(({ row }) => row.live || row.compared > 0);
  return { shown, silent: all.length - shown.length, moved: all.length, days, now, root: iteration.root };
}

function rows(args: CommandArgs, repo: string, known: readonly Run[]): number {
  const { shown, silent, moved, days } = standings(args, repo, known);
  for (const { row, step } of shown) {
    const state = row.live ? "live" : `closed${row.ending === null ? "" : ` (${row.ending})`}`;
    console.log(
      `${row.name} · ${row.host} · ${state} · ${String(row.promotions)} promoted in ${String(row.compared)} compared · ${row.hours.toFixed(1)} h`,
    );
    for (const line of step) console.log(`  ${line}`);
  }
  if (silent > 0) console.log(`and ${String(silent)} closed run(s) that compared nothing`);
  if (moved === 0) console.log(`no campaign moved in the last ${String(days)} day(s)`);
  return 0;
}

export function dueLines(
  standing: readonly Pick<Standing, "row" | "last" | "dir" | "step">[],
  writtenAt: (dir: string) => number,
  now: number,
  days = 2,
): string[] {
  const owed = new Map<string, { name: string; where: string; hours: number; runs: string[] }>();
  const turning: string[] = [];
  for (const { row, last, dir, step } of standing) {
    const { name = "", rest = "" } = step.map((line) => STEP.exec(line)?.groups).find(Boolean) ?? {};
    if (row.live && name === "run" && rest !== "") turning.push(`run · ${row.name} · ${rest}`);
    if (QUIET.has(name)) continue;
    const command = step.find((line) => line.startsWith("  "))?.trim() ?? `bun ${DRIVER} open ${row.name}`;
    const unread = row.live ? Number.NEGATIVE_INFINITY : last;
    const [since, where] =
      dir === null ? [unread, `${rest} · ${command}`] : [writtenAt(dir), `bun ${DRIVER} next ${dir}`];
    const key = `${dir ?? row.name} ${name}`;
    const runs = [...(owed.get(key)?.runs ?? []), row.name];
    owed.set(key, { name, where, hours: (now - since) / HOUR_MS, runs });
  }
  const stood = ({ hours }: { hours: number }) => Number.isFinite(hours) && hours >= days * 24;
  const taken = [...owed.values()]
    .filter((each) => !stood(each))
    .toSorted((one, other) => other.hours - one.hours);
  const left = owed.size - taken.length;
  const oldest = Math.max(0, ...taken.map(({ hours }) => hours).filter(Number.isFinite));
  const listed = taken.length === 0 ? "" : `, the oldest listed for ${oldest.toFixed(1)} h`;
  const live = standing.filter(({ row }) => row.live).length;
  return [
    `due at ${new Date(now).toISOString().slice(0, 16)}Z · ${
      owed.size === 0 ? "nothing owed" : `${String(owed.size)} step(s) owed${listed}`
    } · ${String(live)} run(s) live`,
    ...taken.map(({ name, where, runs: [run = "", ...others], hours }) => {
      const more = others.length > 0 ? ` and ${String(others.length)} more` : "";
      return `${name} · ${Number.isFinite(hours) ? `${hours.toFixed(1)} h` : "new"} · ${run}${more} · ${where}`;
    }),
    ...(left === 0
      ? []
      : [
          `and ${String(left)} of them owed for ${String(days)} day(s) or more: take each or pass it with a row in its deviations.md`,
        ]),
    ...turning,
  ];
}

function changedAt(dir: string): number {
  const entries = (folder: string) =>
    existsSync(folder) ? readdirSync(folder).map((entry) => join(folder, entry)) : [];
  return Math.max(
    ...[dir, ...entries(dir), ...entries(join(dir, "lanes"))].flatMap((path) => {
      try {
        return [statSync(path).mtimeMs];
      } catch {
        return [];
      }
    }),
  );
}

function unmeasured(repo: string, head: string, { row, commit }: Pick<Standing, "row" | "commit">) {
  if (commit === null) return `measures · ${row.name} · no launch receipt names its commit`;
  const paths = [...CODE_TREES, "package.json", "bun.lock"];
  const moved = gitMaybe(repo, "diff", "--name-only", commit, head, "--", ...paths);
  const files = moved?.split("\n").filter(Boolean).length ?? 0;
  const reading =
    moved === null
      ? `its diff against ${head.slice(0, 9)} could not be read`
      : files === 0
        ? `${head.slice(0, 9)}, the commit this command runs from, changes nothing it runs`
        : `${String(files)} file(s) of the code a solve runs differ at ${head.slice(0, 9)}, the commit this command runs from, measured by no run until one is forked there`;
  return `measures · ${row.name} · ${commit.slice(0, 9)} · ${reading}`;
}

function due(args: CommandArgs, repo: string, known: readonly Run[]): number {
  const { shown, days, now, root } = standings(args, repo, known, args.positionals.slice(1));
  const allRecent = standings(args, repo, known, []).shown;
  const head = gitMaybe(repo, "rev-parse", "HEAD") ?? "HEAD";
  for (const line of dueLines(shown, changedAt, now, days)) console.log(line);
  for (const line of domainBreakers(allRecent)) console.log(line);
  const activeDomains = new Set(allRecent.map(({ row }) => domainOf(row.name)));
  for (const line of promptDriftIn(known, activeDomains)) console.log(line);
  for (const line of pendingOutsideReads(
    outsideOf(root),
    shown.map(({ row }) => row.name),
  )) {
    console.log(line);
  }
  for (const each of shown.filter(({ row }) => row.live)) console.log(unmeasured(repo, head, each));
  return 0;
}

function open(args: CommandArgs, repo: string): number {
  const runs = (args.positionals[1] ?? "").split(",").filter((name) => name !== "");
  if (runs.length === 0) args.die(USAGE);
  for (const name of runs) readNamed(name, repo);
  const root = wriRoot(repo);
  const hosts = envRunsFile(repo);
  const day = new Date().toISOString().slice(0, 10);
  const out = resolve(args.value("out") ?? join(root, `${day}-${runs.join("+")}`));
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, MARKER),
    `${JSON.stringify({ opened: new Date().toISOString(), runs, protocol: PROTOCOL }, null, 2)}\n`,
  );
  const start = [WRI, "start", "--log", runs.join(","), "--out", out, "--snapshot"];
  const env = existsSync(hosts) ? [`--env-file=${hosts}`] : [];
  const started = runSync([capturedExecPath, ...env, ...start], { cwd: repo });
  runtimeProcess.stdout.write(started.stdout);
  runtimeProcess.stderr.write(started.stderr);
  if (started.exitCode !== 0) return started.exitCode ?? 1;
  for (const line of nextOf(out, { root })) console.log(line);
  return 0;
}

function ledgerViews(
  dir: string,
  root: string,
  lengthOf: Where["lengthOf"],
  liveOf: (run: string) => boolean = () => false,
): string[] {
  const own = existsSync(join(dir, INVESTIGATION));
  const shared = basename(dir) === "predictions";
  const runs = own
    ? runsOf(dir)
    : readdirSync(dir).flatMap((file) => {
        const legacy = /^predictions-(.+)\.md$/u.exec(file)?.[1];
        if (legacy !== undefined) return [legacy];
        return shared && file.endsWith(".md") && !file.startsWith("outcomes-")
          ? [file.slice(0, -".md".length)]
          : [];
      });
  const readers = own ? [] : investigations(root);
  const ledgers = runs.map((name) => {
    const iteration = own ? dir : readers.find(({ names: theirs }) => theirs.includes(name))?.dir;
    const plan = iteration === undefined ? "" : read(join(iteration, PLAN));
    const older = read(ledgerOf(root, dir, `still-missing-${name}.md`) ?? "");
    const awaited = iteration !== undefined || liveOf(name);
    return { ...ledgersOf(root, dir, name), plan, awaited, older, events: lengthOf(name) };
  });
  return [
    `# Ledger views of ${dir}`,
    "",
    "Derived from each run's predictions and outcomes and its iteration's plan: never write them by hand.",
    "",
    ...cycleViewOf(ledgers),
    "",
    ...droppedOf(ledgers, carriedIn(root, dir)),
    ...ledgers.flatMap((run) => ["", ...stillMissingOf(run)]),
  ];
}

function main(args: CommandArgs): number {
  const repo = runtimeProcess.cwd();
  const [verb, dir] = args.positionals;
  if (verb === "open") return open(args, repo);
  const known = readable(repo);
  if (verb === "due") return due(args, repo, known);
  if (verb !== "next" && verb !== "ledger") return rows(args, repo, known);
  if (dir === undefined) args.die(USAGE);
  const iteration = knownIn(repo, known);
  const lines =
    verb === "next"
      ? nextOf(resolve(dir), iteration)
      : ledgerViews(resolve(dir), iteration.root, iteration.lengthOf, iteration.liveOf);
  for (const line of lines) console.log(line);
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "wri2p2", usage: USAGE, options: OPTIONS, positionals: [0, 64] }, main);
}
