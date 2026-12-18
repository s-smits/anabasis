import type { CommandArgs } from "#skills/main/cli.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { byFrequency, countBy } from "#src/meta/tally.ts";
import {
  answeredBy,
  functionsOf,
  LEDGER,
  linesOf,
  mutantIds,
  mutantsOf,
  type Result,
  resultsOf,
  verdictOf,
} from "./shared.ts";

const ANSWERED_SHARE = 0.1;
type Site = Pick<Result, "id" | "file" | "line" | "label">;

export function clustersOf(
  root: string,
  survivors: readonly Site[],
  ids = new Map<string, Map<string, Site>>(),
) {
  return [...Map.groupBy(survivors, (r) => r.file)]
    .flatMap(([file, rows]) => {
      const fns = existsSync(join(root, file)) ? functionsOf(root, file) : [];
      const groups = Map.groupBy(rows, (row) => {
        const offset = Number(row.id.slice(file.length + 1).split(":")[0]);
        return fns.findLast((fn) => fn.start <= offset && offset < fn.end);
      });
      const total = ids.get(file)?.size ?? (existsSync(join(root, file)) ? mutantIds(root, file).size : 0);
      const dense = rows.length >= 10 || (rows.length >= 2 && total > 0 && rows.length / total >= 0.2);
      return [...groups].map(([owner, group]) => ({
        file,
        fn: owner?.name ?? "<module>",
        line: owner?.declLine ?? Math.min(...group.map((row) => row.line)),
        count: group.length,
        share: total === 0 ? "unknown" : `${String(rows.length)}/${String(total)}`,
        route: dense || group.length >= 5 ? "commit-r" : "review E2E path",
        operators: byFrequency(group, (row) => row.label)
          .map(([label, hits]) => `${label} ×${String(hits.length)}`)
          .join(", "),
        sites: group.toSorted((a, b) => a.line - b.line || compareCodeUnits(a.label, b.label)),
      }));
    })
    .toSorted((a, b) => b.count - a.count || compareCodeUnits(a.file, b.file) || a.line - b.line);
}

function comparison({ killed }: Result, old: string) {
  const others = new Set(Object.entries(killed).flatMap(([n, k]) => (n === old ? [] : [k])));
  const kept = others.has(true);
  if (!kept && (killed[old] === null || killed[old] === undefined || others.has(null))) return "unread";
  return `${killed[old] === true ? "O" : "-"}${kept ? "N" : "-"}`;
}

export function report(args: CommandArgs, results: readonly string[]): number {
  for (const file of results) {
    if (!existsSync(file)) return args.die(`results file does not exist: ${file}`);
  }
  const before = args.value("before");
  if (before !== null && !existsSync(before)) return args.die(`--before file does not exist: ${before}`);
  const [old, rows, sources, ids] = [
    args.value("old"),
    resultsOf(...results),
    new Map<string, string[]>(),
    new Map<string, Map<string, Site>>(),
  ];
  const sourceOf = (f: string) => {
    if (!sources.has(f)) sources.set(f, existsSync(f) ? readFileSync(f, "utf8").split("\n") : []);
    return sources.get(f) ?? [];
  };
  const ledger = linesOf(LEDGER);
  const answered = answeredBy(ledger.join("\n"), (f, l) => sourceOf(f)[l - 1] ?? "");
  const staleIds = new Set<string>();
  const sitesOf = (file: string) => {
    const cached = ids.get(file);
    if (cached !== undefined) return cached;
    const sites = new Map((existsSync(file) ? mutantsOf(".", file) : []).map((m) => [m.id, m]));
    ids.set(file, sites);
    return sites;
  };
  const current = ({ file, id, label, line }: Result) => {
    const site = sitesOf(file).get(id);
    if (site?.line === line && site.label === label) return true;
    staleIds.add(id);
    return false;
  };
  const classified = rows.map((row) => {
    const verdict = old === null ? verdictOf(row) : comparison(row, old);
    if (verdict === "O-" && args.flag("clusters") && !current(row)) return { row, verdict: "unread" };
    if (verdict !== "survived") return { row, verdict };
    return { row, verdict: !current(row) ? "unread" : answered(row) ? "answered" : verdict };
  });
  if (staleIds.size > 0)
    console.error(
      `${String(staleIds.size)} stale mutant IDs counted as unread. Regenerate with mutate.ts list --ids.`,
    );
  const loss = old === null ? "survived" : "O-";
  const unanswered = classified.filter(({ verdict }) => verdict === loss || verdict === "unread");
  const stale = ledger.slice(1).filter((row) => {
    const [file = "", label, source] = row.split("\t");
    const lines = sourceOf(file);
    return !sitesOf(file)
      .values()
      .some((m) => (label === "*" || label === m.label) && lines[m.line - 1]?.trim() === source);
  });
  for (const r of stale) {
    console.error(`ledger row matches no current mutant: ${r.split("\t").slice(0, 3).join("  ")}`);
  }
  const found = before === null ? 0 : resultsOf(before).filter((r) => verdictOf(r) === "survived").length;
  const answers = classified.filter(({ verdict }) => verdict === "answered").length;
  const overAnswered = before !== null && answers > found * ANSWERED_SHARE;
  if (overAnswered) {
    console.error(
      `${String(answers)} survivors answered of the ${String(found)} the pass found; fix all but ${String(Math.floor(found * ANSWERED_SHARE))}`,
    );
  }
  const open = Number(unanswered.length + stale.length > 0 || overAnswered);
  if (args.flag("survivors")) {
    for (const { row } of unanswered) console.log(row.id);
    return open;
  }
  if (args.flag("clusters")) {
    const measured = classified.filter(({ verdict }) => verdict !== "unread").length;
    const survived = unanswered.flatMap(({ row, verdict }) => (verdict === loss ? [row] : []));
    console.log("file  function  survived  route  file share  operators");
    for (const c of clustersOf(".", survived, ids)) {
      console.log(
        `${c.file}  ${c.fn}:${String(c.line)}  ${String(c.count)}  ${c.route}  ${c.share}  ${c.operators}`,
      );
      for (const [line, group] of Map.groupBy(c.sites, (site) => site.line)) {
        console.log(
          `  ${String(line)} [${group.map((site) => site.label).join(", ")}] ${sourceOf(c.file)[line - 1]?.trim() ?? ""}`,
        );
      }
    }
    for (const { row, verdict } of unanswered)
      if (verdict === "unread") console.log(`${staleIds.has(row.id) ? "stale" : "unread"}  ${row.id}`);
    console.log(
      `${String(survived.length)}/${String(measured)} ${loss}, ${String(rows.length - measured)} unread`,
    );
    return open;
  }
  const cols =
    old === null ? ["killed", "answered", "survived", "unread"] : ["ON", "O-", "-N", "--", "unread"];
  console.log(["file", ...cols].join("  "));
  for (const [file, group] of byFrequency(classified, ({ row }) => row.file)) {
    const counts = countBy(group, ({ verdict }) => verdict);
    console.log([file, ...cols.map((k) => String(counts[k] ?? 0))].join("  "));
  }
  return open;
}
