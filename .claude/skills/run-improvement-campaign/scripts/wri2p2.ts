#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { lastAt } from "#skills/main/logs.ts";
import { openingOf as campaignOpeningOf } from "#src/campaign/opening.ts";
import { eventsOf } from "#src/kernel/log.ts";
import { HOUR_MS } from "#src/meta/text.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { armedPauseLabel } from "#tools/runs/pulse.ts";
import { launchOf, stillRunning } from "#tools/runs/receipt.ts";
import {
  campaignOriginKey,
  domainOf,
  everyRun,
  HERE,
  isCampaign,
  keepBestOrigin,
  logEvents,
  processes,
  promptOpeningOf,
  readable,
  type Run,
  type Running,
} from "#tools/runs/registry.ts";
import { DRIVER, type Progress, progressOf, triggerOf } from "#tools/runs/summary.ts";
import { openForecasts } from "#tools/wri/findings.ts";

const BREAKER = { runs: 2, comparisons: 6 } as const;
const USAGE = `usage: bun ${DRIVER} due [<part> ...] [--days 2]`;

type Row = Progress & { readonly name: string; readonly host: string };
interface Standing {
  readonly path: string;
  readonly row: Row;
  readonly opened: number;
  readonly step: string | null;
}

function held<T>(path: string, reader: (path: string) => T, lenient = false): T | null {
  try {
    return reader(path);
  } catch (cause) {
    if (!lenient && existsSync(path)) throw cause;
    return null;
  }
}

export function stepOf(
  row: Pick<Row, "name" | "live" | "ablationPaused">,
  trigger: string | null,
  pauseArmed: boolean,
  forecasts: { readonly path: string; readonly open: readonly string[] | null },
): string | null {
  if (trigger === null) return null;
  if (!row.live || row.ablationPaused === true) {
    if (forecasts.open === null) return `read · ${row.name} · ${trigger} · no forecast in ${forecasts.path}`;
    return forecasts.open.length === 0
      ? null
      : `settle · ${row.name} · ${trigger} · ${forecasts.open.join(", ")} still open in ${forecasts.path}`;
  }
  if (pauseArmed) return null;
  return `decide · ${row.name} · ${trigger} · read it, then continue or pause (run-improvement-campaign §5)`;
}

interface PromptRecord {
  readonly name: string;
  readonly opened: number;
  readonly promotions: number;
  readonly promptHash: string | null;
}

export function promptDriftWarnings(runs: readonly PromptRecord[]): string[] {
  return [
    ...Map.groupBy(
      runs.filter(({ promptHash }) => promptHash !== null),
      ({ name }) => domainOf(name),
    ).entries(),
  ]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([domain, items]) => {
      const ordered = items.toSorted((a, b) => b.opened - a.opened);
      const [latest] = ordered;
      const anchor = ordered.find(({ promotions }) => promotions > 0);
      if (latest === undefined || anchor === undefined || latest.promptHash === anchor.promptHash) return [];
      return [
        `prompt-drift · ${domain} · ${latest.name} prompt ${(latest.promptHash ?? "").slice(0, 10)} differs from newest promoted run ${anchor.name} (${(anchor.promptHash ?? "").slice(0, 10)}): verify intended change before launching`,
      ];
    });
}

const isAlertRun = (r: Run, domains: ReadonlySet<string>) =>
  isCampaign(r) && r.seed !== true && !r.name.startsWith("test-") && domains.has(domainOf(r.name));

export function domainBreakers(standing: readonly Pick<Standing, "row" | "opened">[]): string[] {
  const byDomain = Map.groupBy(
    standing.filter(
      ({ row }) =>
        (!row.live || row.ablationPaused === true) &&
        row.ending !== "environment" &&
        row.ending !== "exam" &&
        row.compared > 0,
    ),
    ({ row }) => domainOf(row.name),
  );
  const lines: string[] = [];
  for (const [domain, items] of byDomain) {
    let [streak, comparisons] = [0, 0];
    for (const { row } of items.toSorted((a, b) => b.opened - a.opened)) {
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

function standings(args: CommandArgs, repo: string, known: readonly Run[]) {
  const [now, days, running] = [Date.now(), args.int("days") ?? 2, processes()];
  return known
    .filter((r) => isCampaign(r) && r.seed !== true && !r.name.startsWith("test-"))
    .flatMap((run): Standing[] => {
      const [last, live] = [held(run.path, lastAt), stillRunning(run, running)];
      if (last === null || (!live && now - Date.parse(last) >= days * 24 * HOUR_MS)) return [];
      const events = held(run.path, logEvents);
      if (events === null) return [];
      const row = progressOf({ name: run.name, host: run.archived ?? HERE, live }, events, now);
      if (!row.live && row.compared === 0) return [];
      const path = join(mainTree(repo), ".ana", "wri", "predictions", `${run.name}.md`);
      const open = existsSync(path) ? openForecasts(readFileSync(path, "utf8"), events.length) : null;
      const armed = armedPauseLabel(events, launchOf(run, events).index, live, now) !== null;
      return [
        {
          path: run.path,
          row,
          opened: Date.parse(events[0]?.at ?? "") || 0,
          step: stepOf(row, triggerOf(row), armed, { path, open }),
        },
      ];
    });
}

export function domainAlerts(
  known: readonly Run[],
  domains: ReadonlySet<string>,
  now: number,
  running: readonly Running[] | null = processes(),
  lenient = false,
): string[] {
  const byOrigin = new Map<
    string,
    Pick<Standing, "row" | "opened"> & {
      readonly name: string;
      readonly promptHash: string | null;
      readonly score: readonly number[];
    }
  >();
  for (const run of known) {
    if (!isAlertRun(run, domains)) continue;
    const events = held(run.path, logEvents, lenient);
    if (events === null) continue;
    const proj = campaignOpeningOf(events)?.project ?? null;
    if (proj !== null && domainOf(proj) !== domainOf(run.name)) continue;
    const live = running === null ? true : stillRunning(run, running);
    const raw = progressOf({ name: run.name, host: run.archived ?? HERE, live }, events, now);
    const row = running === null ? { ...raw, live: raw.ending === null && raw.ablationPaused !== true } : raw;
    const openEv = eventsOf(events, "campaign.opened")[0]?.event;
    const opened = Date.parse(openEv?.at ?? events[0]?.at ?? "");
    const key = (openEv === undefined ? null : campaignOriginKey(openEv.at, proj)) ?? run.path;
    const promptHash = held(run.path, promptOpeningOf, lenient)?.promptHash ?? null;
    const lastMs = Date.parse(events.at(-1)?.at ?? "");
    keepBestOrigin(byOrigin, key, {
      row,
      opened: Number.isNaN(opened) ? 0 : opened,
      name: row.name,
      promptHash,
      score: [events.length, Number.isNaN(lastMs) ? 0 : lastMs],
    });
  }
  const unique = [...byOrigin.values()];
  const drift = unique
    .filter(({ row }) => !row.name.startsWith("sim-"))
    .map(({ row, ...kept }) => ({ ...kept, promotions: row.promotions }));
  return [...domainBreakers(unique), ...promptDriftWarnings(drift)];
}

function main(args: CommandArgs): number {
  const [repo, [verb, ...parts]] = [runtimeProcess.cwd(), args.positionals];
  if (verb !== "due") args.die(USAGE);
  const [all, own] = [everyRun(repo), new Set(readable(repo).map(({ path }) => path))];
  const known = standings(args, repo, all);
  const shown = known.filter(
    ({ path, row }) => own.has(path) && (parts.length === 0 || parts.some((p) => row.name.includes(p))),
  );
  const steps = shown.flatMap(({ step }) => step ?? []);
  const live = shown.filter(({ row }) => row.live).length;
  console.log(`${String(steps.length)} step(s) due · ${String(live)} run(s) live`);
  const domains = new Set(known.map(({ row }) => domainOf(row.name)));
  for (const line of [...steps, ...domainAlerts(all, domains, Date.now())]) console.log(line);
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "wri2p2", usage: USAGE, options: { days: "int" }, positionals: [0, 64] }, main);
}
