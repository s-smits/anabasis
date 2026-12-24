#!/usr/bin/env bun
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { lastAt } from "#skills/main/logs.ts";
import { retainedPromotedDigests } from "#src/campaign/climb.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { lastReports } from "#src/kernel/reports.ts";
import { asRecord, isNumber, type JsonObject } from "#src/meta/json-shape.ts";
import { HOUR_MS } from "#src/meta/text.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { basename, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { stillRunning } from "#tools/runs/receipt.ts";
import {
  domainOf,
  everyRun,
  fileStat,
  isCampaign,
  logEvents,
  processes,
  promptOpeningOf,
  readable,
  type Run,
} from "#tools/runs/registry.ts";
import { DRIVER, type Progress, progressOf, triggerOf } from "#tools/runs/summary.ts";
import { openForecasts, outcomesOf } from "#tools/wri/findings.ts";

const USAGE = `usage: bun ${DRIVER} due [<part> ...] [--days 2]`;

type Row = Progress & { readonly name: string };

function held<T>(path: string, reader: (path: string) => T, lenient = false): T | null {
  try {
    return reader(path);
  } catch (cause) {
    if (!lenient && existsSync(path)) throw cause;
    return null;
  }
}

interface Forecast {
  readonly path: string;
  readonly open: readonly string[] | null;
  readonly unread: readonly string[];
}

const tallyOf = (scored: JsonObject | null): string =>
  scored === null
    ? "without a score"
    : [scored.wins, scored.losses, scored.ties].map((n) => (isNumber(n) ? String(n) : "?")).join("-");

export function forecastOf(folder: string, name: string, events: readonly LogEvent[]): Forecast {
  const named = `\`${name}\``;
  const own = join(folder, `${name}.md`);
  const text = (path: string) => readFileSync(path, "utf8");
  const path = existsSync(own)
    ? own
    : ((existsSync(folder) ? readdirSync(folder) : [])
        .filter((file) => file.endsWith(".md"))
        .map((file) => join(folder, file))
        .find((file) =>
          text(file)
            .split("\n")
            .some((line) => line.startsWith("Runs: ") && line.includes(named)),
        ) ?? own);
  const written = existsSync(path) ? text(path) : "";
  const lines = written.split("\n");
  return {
    path,
    open: outcomesOf(written).size === 0 ? null : openForecasts(written, events.length),
    unread: lastReports(events).flatMap(({ session, data }) =>
      lines.some((line) => line.startsWith(`Read ${session} of ${named}`))
        ? []
        : [`${session} ${tallyOf(asRecord(data.scored))}`],
    ),
  };
}

export function stepOf(
  row: Pick<Row, "name" | "live" | "ablationPaused" | "compared">,
  trigger: string | null,
  { path, open, unread }: Forecast,
): string | null {
  const file = join("predictions", basename(path));
  if (unread.length > 0)
    return `read · ${row.name} · ${unread.join(", ")} · no "Read" line for it in ${file}`;
  if (row.live && row.ablationPaused !== true)
    return row.compared === 0 && trigger !== null
      ? `look · ${row.name} · ${trigger}, no comparison yet`
      : null;
  if (open === null ? row.compared === 0 : open.length === 0) return null;
  const left = open === null ? "no forecast this command can read" : `${open.join(", ")} still open`;
  return `settle · ${row.name} · ${trigger ?? "closed"} · ${left} in ${file}`;
}

const isCounted = (run: Run) => isCampaign(run) && run.seed !== true && !run.name.startsWith("test-");

function stepsDue(args: CommandArgs, repo: string, known: readonly Run[]) {
  const [now, days, running] = [Date.now(), args.int("days") ?? 2, processes()];
  return known.filter(isCounted).flatMap((run) => {
    const [last, live] = [held(run.path, lastAt), stillRunning(run, running)];
    if (last === null || (!live && now - Date.parse(last) >= days * 24 * HOUR_MS)) return [];
    const events = held(run.path, logEvents);
    if (events === null) return [];
    const row = progressOf({ name: run.name, live }, events, now);
    const forecast = forecastOf(join(mainTree(repo), ".ana", "wri", "predictions"), run.name, events);
    return [{ path: run.path, row, step: stepOf(row, triggerOf(row), forecast) }];
  });
}

export function promptDrift(known: readonly Run[], domains: ReadonlySet<string>, lenient = false): string[] {
  const openings = known.flatMap((run) => {
    if (!isCounted(run) || run.name.startsWith("sim-") || !domains.has(domainOf(run.name))) return [];
    const opening = held(run.path, promptOpeningOf, lenient);
    if (opening === null) return [];
    if (opening.project !== null && domainOf(opening.project) !== domainOf(run.name)) return [];
    return [{ name: run.name, path: run.path, size: fileStat(run.path)?.size ?? 0, ...opening }];
  });
  return [...Map.groupBy(openings, ({ name }) => domainOf(name))]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([domain, items]) => {
      const newestFirst = [...Map.groupBy(items, ({ opened }) => opened).values()]
        .flatMap((copies) => copies.toSorted((a, b) => b.size - a.size).slice(0, 1))
        .toSorted((a, b) => b.opened - a.opened);
      const [latest] = newestFirst;
      const promoted = newestFirst.find(
        ({ path }) => retainedPromotedDigests(held(path, logEvents, lenient) ?? []).length > 0,
      );
      if (latest === undefined || promoted === undefined || latest.promptHash === promoted.promptHash)
        return [];
      return [
        `prompt-drift · ${domain} · ${latest.name} prompt ${latest.promptHash.slice(0, 10)} differs from newest promoted run ${promoted.name} (${promoted.promptHash.slice(0, 10)}): verify intended change before launching`,
      ];
    });
}

function main(args: CommandArgs): number {
  const [repo, [verb, ...parts]] = [runtimeProcess.cwd(), args.positionals];
  if (verb !== "due") args.die(USAGE);
  const [all, own] = [everyRun(repo), new Set(readable(repo).map(({ path }) => path))];
  const known = stepsDue(args, repo, all);
  const shown = known.filter(
    ({ path, row }) => own.has(path) && (parts.length === 0 || parts.some((p) => row.name.includes(p))),
  );
  const steps = shown.flatMap(({ step }) => step ?? []);
  const live = shown.filter(({ row }) => row.live).length;
  console.log(`${String(steps.length)} step(s) due · ${String(live)} run(s) live`);
  const domains = new Set(known.map(({ row }) => domainOf(row.name)));
  for (const line of [...steps, ...promptDrift(all, domains)]) console.log(line);
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "wri2p2", usage: USAGE, options: { days: "int" }, positionals: [0, 64] }, main);
}
