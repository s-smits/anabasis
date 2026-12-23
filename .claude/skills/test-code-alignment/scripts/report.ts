import type { CommandArgs } from "#skills/main/cli.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { join } from "#src/meta/path.ts";
import { byFrequency, countBy } from "#src/meta/text.ts";
import { type Mutant, mutantsById } from "./faults.ts";
import { suiteSelector } from "./reach.ts";
import { answeredBy, functionsOf, LEDGER, linesOf, type Result, resultsOf, verdictOf } from "./shared.ts";
import { TYPES } from "./types.ts";

const ANSWERED_SHARE = 0.1;
type Site = Pick<Result, "id" | "file" | "line" | "label">;

export const removes = ({ label }: Pick<Site, "label">) => label.startsWith("delete ");

function leftOut(root: string, survivors: readonly Result[]): string[] {
  const { suitesFor } = suiteSelector(root);
  const isTest = (name: string) =>
    ["", "test"].some((folder) => existsSync(join(root, folder, `${name}.test.ts`)));
  const byTest = survivors.filter(({ killed }) => Object.keys(killed).some(isTest));
  return [...Map.groupBy(byTest, ({ file }) => file)].flatMap(([file, rows]) => {
    const reaching = Object.keys(suitesFor(file));
    const short = rows.filter(({ killed }) => reaching.some((name) => !Object.hasOwn(killed, name)));
    const names = reaching.filter((name) => short.some(({ killed }) => !Object.hasOwn(killed, name)));
    return short.length === 0
      ? []
      : [
          `${file}: ${String(short.length)} of ${String(rows.length)} missed without ${String(names.length)} of the ${String(reaching.length)} tests that reach it (${names.join(", ")}); run them with --suites auto --stop-at-kill`,
        ];
  });
}

export function clustersOf(
  root: string,
  survivors: readonly Site[],
  known = new Map<string, ReadonlyMap<string, Mutant>>(),
) {
  return [...Map.groupBy(survivors, (r) => r.file)]
    .flatMap(([file, rows]) => {
      const fns = existsSync(join(root, file)) ? functionsOf(root, file) : [];
      const mutants = known.get(file) ?? mutantsById(root, file);
      const groups = Map.groupBy(rows, ({ id }) => {
        const at = mutants.get(id)?.start ?? -1;
        return fns.findLast((fn) => fn.start <= at && at < fn.end);
      });
      const total = mutants.size;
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
        sites: group.toSorted(
          (a, b) => a.line - b.line || compareCodeUnits(a.label, b.label) || compareCodeUnits(a.id, b.id),
        ),
      }));
    })
    .toSorted(
      (a, b) =>
        b.count - a.count ||
        compareCodeUnits(a.file, b.file) ||
        a.line - b.line ||
        compareCodeUnits(a.fn, b.fn),
    );
}

function comparison({ killed }: Result, old: string) {
  const others = new Set(Object.entries(killed).flatMap(([n, k]) => (n === old ? [] : [k])));
  const kept = others.has(true);
  if (killed[TYPES] === true) return "ON";
  if (!kept && (killed[old] == null || others.has(null))) return "unread";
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
    new Map<string, ReadonlyMap<string, Mutant>>(),
  ];
  const sourceOf = (f: string) => {
    if (!sources.has(f)) sources.set(f, existsSync(f) ? readFileSync(f, "utf8").split("\n") : []);
    return sources.get(f) ?? [];
  };
  const ledger = linesOf(LEDGER);
  const staleIds = new Set<string>();
  const sitesOf = (file: string) => {
    const cached = ids.get(file);
    if (cached !== undefined) return cached;
    const sites = mutantsById(".", file);
    ids.set(file, sites);
    return sites;
  };
  const answered = answeredBy(
    ledger.join("\n"),
    (f, l) => sourceOf(f)[l - 1] ?? "",
    (file) => sitesOf(file).values(),
  );
  const classified = rows.map((measured) => {
    const verdict = old === null ? verdictOf(measured) : comparison(measured, old);
    if (verdict !== "survived" && verdict !== "O-") return { row: measured, verdict };
    const line = sitesOf(measured.file).get(measured.id)?.line;
    if (line === undefined) {
      staleIds.add(measured.id);
      return { row: measured, verdict: "unread" };
    }
    const row = { ...measured, line };
    return { row, verdict: verdict === "survived" && answered(row) ? "answered" : verdict };
  });
  if (staleIds.size > 0)
    console.error(
      `${String(staleIds.size)} stale mutant IDs counted as unread. Regenerate with mutate.ts list --ids.`,
    );
  const loss = old === null ? "survived" : "O-";
  const unanswered = classified.filter(({ verdict }) => verdict === loss || verdict === "unread");
  const found = before === null ? 0 : resultsOf(before).filter((r) => verdictOf(r) === "survived").length;
  const answers = classified.filter(({ verdict }) => verdict === "answered").length;
  const overAnswered = before !== null && answers > found * ANSWERED_SHARE;
  if (overAnswered) {
    console.error(
      `${String(answers)} survivors answered of the ${String(found)} the pass found; fix all but ${String(Math.floor(found * ANSWERED_SHARE))}`,
    );
  }
  const open = Number(unanswered.length > 0 || overAnswered);
  const missed = unanswered.flatMap(({ row, verdict }) => (verdict === loss ? [row] : []));
  if (old === null && missed.length > 0) for (const line of leftOut(".", missed)) console.error(line);
  if (args.flag("survivors")) {
    for (const { row } of unanswered) console.log(row.id);
    return open;
  }
  if (args.flag("clusters")) {
    const measured = classified.filter(({ verdict }) => verdict !== "unread").length;
    console.log("file  function  survived  route  file share  operators");
    for (const c of clustersOf(".", missed, ids)) {
      console.log(
        `${c.file}  ${c.fn}:${String(c.line)}  ${String(c.count)}  ${c.route}  ${c.share}  ${c.operators}`,
      );
      for (const [line, group] of Map.groupBy(c.sites, (site) => site.line)) {
        console.log(
          `  ${String(line)} [${group.map((site) => site.label).join(", ")}] ${sourceOf(c.file)[line - 1]?.trim() ?? ""}`,
        );
      }
    }
    const spare = missed.filter(removes);
    if (spare.length > 0) console.log("no test notices these going; delete them or name what they protect:");
    for (const { file, line } of spare)
      console.log(`  ${file}:${String(line)} ${sourceOf(file)[line - 1]?.trim() ?? ""}`);
    for (const { row, verdict } of unanswered)
      if (verdict === "unread") console.log(`${staleIds.has(row.id) ? "stale" : "unread"}  ${row.id}`);
    console.log(
      `${String(missed.length)}/${String(measured)} ${loss}, ${String(rows.length - measured)} unread`,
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
