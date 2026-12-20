import { toLabel } from "../../../../src/campaign/comparison.ts";
import { campaignOf, type CampaignStep } from "../../../../src/campaign/summary.ts";
import { proposalsOf } from "../../../../src/kernel/history.ts";
import { CALL_KINDS, LOG_FILE, type LogEvent, readCompact } from "../../../../src/kernel/log.ts";
import { lastReports, poolOf } from "../../../../src/kernel/reports.ts";
import { practiceRan, ranUnder, rejected, solvesIn } from "../../../../src/kernel/solves.ts";
import { sha256 } from "../../../../src/meta/digest.ts";
import { closeSync, existsSync, openSync, readSync, statSync } from "../../../../src/meta/filesystem.ts";
import { isString } from "../../../../src/meta/json-shape.ts";
import { basename, join } from "../../../../src/meta/path.ts";
import { errorMessage } from "../../../../src/meta/runtime-values.ts";
import {
  CAMPAIGNS,
  campaignsIn,
  isCampaign,
  processes,
  readable,
  type Run,
  writers,
} from "../../../../tools/runs/registry.ts";
import type { AnswerOf, Endpoint, Issue, Query, Rulings, Tier, Withheld } from "../models.ts";

export interface Log {
  readonly events: readonly LogEvent[];
}

export function once<T>(make: (log: Log) => T): (log: Log) => T {
  const kept = new WeakMap<Log, { readonly value: T }>();
  return (log) => {
    const found = kept.get(log);
    if (found !== undefined) return found.value;
    const value = make(log);
    kept.set(log, { value });
    return value;
  };
}

export const campaignIn = once(({ events }) => campaignOf(events));
export const reportsIn = once(({ events }) => lastReports(events));
export const ranIn = once(({ events }) => ranUnder(events));
export const practiceIn = once(({ events }) => new Set(practiceRan(events).map(({ id }) => id)));
export const proposalsIn = once(({ events }) => proposalsOf(events));
export const poolIn = once(({ events }) => poolOf(events));
const reportedIdsIn = once((log) => new Set(reportsIn(log).map(({ session }) => session)));
const unsettledIn = once((log) => {
  const waiting = new Set<string>();
  for (const { session, data } of reportsIn(log)) {
    if ((data.settled ?? null) !== null) continue;
    for (const solve of toLabel(log.events, session).aside) waiting.add(solve);
  }
  return waiting;
});
const unreportedIn = once((log) => {
  const reports = reportedIdsIn(log);
  return new Set(
    solvesIn(log.events).flatMap(({ id, start }) =>
      isString(start.comparison) && !reports.has(start.comparison) ? [id] : [],
    ),
  );
});
const withheldComparisonsIn = once((log) => {
  const [held, unreported, unsettled] = [new Set<string>(), unreportedIn(log), unsettledIn(log)];
  for (const { id: solve, start, ending } of ranIn(log)) {
    const id = start.comparison;
    if (
      isString(id) &&
      !held.has(id) &&
      rejected(ending) &&
      (unreported.has(solve) || unsettled.has(solve))
    ) {
      held.add(id);
    }
  }
  return held;
});
export const rulingWithheld = (log: Log, solve: string): Withheld =>
  unreportedIn(log).has(solve) ? "report" : unsettledIn(log).has(solve) ? "label" : null;
export const unsettledCount = (log: Log): number => unsettledIn(log).size;
export function rulingsOf(log: Log, step: Extract<CampaignStep, { readonly step: "comparison" }>): Rulings {
  const { rulings: kinds } = step;
  return !reportedIdsIn(log).has(step.id) || withheldComparisonsIn(log).has(step.id)
    ? { withheld: true, ruled: kinds["solver-fail"] + kinds["check-defect"] + kinds.unclear }
    : { withheld: false, kinds };
}

export const examTier = (tier: Tier): boolean => tier === "exam";
export type Trees = "worktrees" | "directory";

export interface Reading {
  readonly repo: string;
  readonly trees: Trees;
  readonly tier: Tier;
  readonly now?: (() => number) | undefined;
}

export type Handler<Name extends Endpoint> = (reading: Reading, query: Query<Name>) => AnswerOf<Name>;

export class Unanswerable extends Error {
  readonly status: 400 | 404;
  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Found extends Run {
  readonly key: string;
  readonly label: string;
}

interface Loaded {
  readonly log: Log | null;
  readonly issues: readonly Issue[];
}

export type Process = "open" | "closed";

interface Listed {
  readonly runs: readonly Run[];
  readonly issues: readonly Issue[];
}

interface Looked {
  readonly at: number;
  readonly where: string;
  readonly found: readonly Found[];
  readonly issues: readonly Issue[];
}

interface Scanned {
  readonly at: number;
  readonly running: ReturnType<typeof processes> | null;
}

interface Opened {
  readonly found: Found;
  readonly log: Log;
  readonly issues: readonly Issue[];
}

interface Kept {
  readonly size: number;
  readonly mtimeMs: number;
  readonly loaded: Loaded;
}

const LOOK_MS = 2000;
const NEWLINE = 0x0a;
const KEEP = 4;

const kept = new Map<string, Kept>();
let looked: Looked | null = null;
let scanned: Scanned | null = null;

export const sourceOf = ({ label, name }: Pick<Found, "label" | "name">): string =>
  `${label}/${CAMPAIGNS}/${name}/${LOG_FILE}`;

function underDirectory(tree: string): Listed {
  const d2 = join(tree, CAMPAIGNS);
  if (!existsSync(d2)) {
    return {
      runs: [],
      issues: [{ level: "warning", source: d2, message: "no .ana/d2 folder here, so no campaign" }],
    };
  }
  try {
    return { runs: campaignsIn(d2, tree), issues: [] };
  } catch (error) {
    return { runs: [], issues: [{ level: "error", source: d2, message: errorMessage(error) }] };
  }
}

function inWorktrees(repo: string): Listed {
  try {
    return { runs: readable(repo).filter(isCampaign), issues: [] };
  } catch (error) {
    return {
      runs: [],
      issues: [
        {
          level: "error",
          source: repo,
          message: `the worktrees could not be listed: ${errorMessage(error)}`,
        },
      ],
    };
  }
}

function keyed(found: readonly Run[]): Found[] {
  const labels = new Map<string, Set<string>>();
  for (const { tree } of found) {
    labels.set(basename(tree), (labels.get(basename(tree)) ?? new Set()).add(tree));
  }
  return found.map((run) => {
    const plain = basename(run.tree);
    const label = (labels.get(plain)?.size ?? 0) > 1 ? `${plain}-${sha256(run.tree).slice(0, 6)}` : plain;
    return { ...run, key: `${label}/${run.name}`, label };
  });
}

export function campaignsFound(reading: Pick<Reading, "repo" | "trees" | "now">): Looked {
  const where = `${reading.trees} ${reading.repo}`;
  const now = (reading.now ?? Date.now)();
  if (looked?.where === where && now - looked.at < LOOK_MS) return looked;
  const listed = reading.trees === "directory" ? underDirectory(reading.repo) : inWorktrees(reading.repo);
  const found = keyed(listed.runs.filter((run) => run.seed !== true));
  looked = { at: now, where, found, issues: listed.issues };
  return looked;
}

export function writing(found: Found): Process | null {
  const now = Date.now();
  if (scanned === null || now - scanned.at >= LOOK_MS) {
    let running: ReturnType<typeof processes> | null;
    try {
      running = processes();
    } catch {
      running = null;
    }
    scanned = { at: now, running };
  }
  if (scanned.running === null) return null;
  return writers(found, scanned.running).length > 0 ? "open" : "closed";
}

function torn(path: string, size: number): boolean {
  if (size === 0) return false;
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== NEWLINE;
  } finally {
    closeSync(fd);
  }
}

export function stampOf(found: Found): string | null {
  try {
    const { size, mtimeMs } = statSync(found.path);
    return `${String(size)}:${String(mtimeMs)}`;
  } catch {
    return null;
  }
}

export function loaded(found: Found, use: "detail" | "list" = "detail"): Loaded {
  const source = sourceOf(found);
  let size: number;
  let mtimeMs: number;
  try {
    ({ size, mtimeMs } = statSync(found.path));
  } catch (error) {
    return { log: null, issues: [{ level: "error", source, message: errorMessage(error) }] };
  }
  const was = kept.get(found.path);
  if (was?.size === size && was.mtimeMs === mtimeMs) {
    if (use === "detail") {
      kept.delete(found.path);
      kept.set(found.path, was);
    }
    return was.loaded;
  }
  let fresh: Loaded;
  try {
    const isTorn = torn(found.path, size);
    const events = readCompact(found.path, use === "list" ? CALL_KINDS : null);
    fresh = isTorn
      ? {
          log: { events },
          issues: [
            {
              level: "warning",
              source,
              message:
                "the last line is torn: an append in flight, or one a crash cut. It is read without that line",
            },
          ],
        }
      : { log: { events }, issues: [] };
  } catch (error) {
    fresh = { log: null, issues: [{ level: "error", source, message: errorMessage(error) }] };
  }
  kept.delete(found.path);
  if (use === "detail") kept.set(found.path, { size, mtimeMs, loaded: fresh });
  for (const path of [...kept.keys()].slice(0, Math.max(0, kept.size - KEEP))) kept.delete(path);
  return fresh;
}

export function campaignAt(reading: Reading, key: string): Opened {
  const found = campaignsFound(reading).found.find((each) => each.key === key);
  if (found === undefined) throw new Unanswerable(404, `no campaign ${key} here`);
  const { log, issues } = loaded(found);
  if (log === null) {
    throw new Error(`${sourceOf(found)} cannot be read: ${issues.map(({ message }) => message).join("; ")}`);
  }
  return { found, log, issues };
}
