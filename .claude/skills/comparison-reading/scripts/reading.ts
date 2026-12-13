#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand } from "#skills/main/cli.ts";
import { namedLogs } from "#skills/main/logs.ts";
import { formatTally } from "#skills/main/print.ts";
import { billedRate } from "#src/campaign/admission.ts";
import { type Called, calledBy, namesOf } from "#src/campaign/names.ts";
import {
  decidedBy,
  isSignificant,
  scoresIn,
  signTestP,
  stepTestIn,
  testedSet,
  testOf,
  UNMEASURED,
  wilcoxonP,
} from "#src/kernel/compare.ts";
import type { Paired, StepTest, Tally } from "#src/kernel/compare.ts";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { headroomStatus, lastReports, pairsReported, poolOf } from "#src/kernel/reports.ts";
import { ended, solvesIn } from "#src/kernel/solves.ts";
import { asNumber, asRecord, asString, isBoolean, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { percent } from "#src/meta/text.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { sideGap, type SideGap } from "#tools/wri/pairs.ts";
import { equalMost, equalNeed, shortOf, spareOf } from "#tools/wri/promotion.ts";

const USAGE = `usage:
  bun .claude/skills/comparison-reading/scripts/reading.ts <log | folder | name> [--comparison <id>] [--level <n>]
  bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log | name>...`;
const OPTIONS = { comparison: "text", level: "number", zone: "flag" } as const;
const APART = ["aside", "short", "disputed", "flagged", "withdrawn"] as const;
const NOT_RECORDED = "not recorded";
const ZONE_HEADER =
  "campaign\tcomparison\tkind\tepoch\treading\ttasks\tref_none\tref_some\tref_all\tref_valid_share\tuntied_validity\tuntied_objective\ttied\tuntied_share\taa_untied\taa_share";

type Tested = Tally & { readonly p: number };
interface Start {
  readonly data: JsonObject;
  readonly rate: number | null;
}
type Zone = Readonly<
  Record<
    "tasks" | "none" | "some" | "all" | "valid" | "solves" | "validity" | "code" | "judge" | "tied",
    number
  >
>;
interface Row {
  readonly session: string;
  readonly reading: string;
  readonly old: string;
  readonly fresh: string | null;
  readonly level: number;
  readonly test: StepTest;
  readonly screened: boolean;
  readonly solves: number | null;
  readonly scored:
    | (Tested & { readonly detectable: number | null | undefined; readonly falseRate: number | null })
    | null;
  readonly unbilled: Tested | null;
  readonly frontier: Tested | null;
  readonly retained: Tested | typeof UNMEASURED | null;
  readonly aa:
    | (Tally & { readonly flips: number | null; readonly omitted: boolean; readonly step: boolean })
    | null;
  readonly reverse: number | null;
  readonly margin: { readonly spare: number } | { readonly short: number | null } | null;
  readonly need: {
    readonly losses: number;
    readonly wins: number | null;
    readonly untied: number;
    readonly most: { readonly wins: number; readonly losses: number } | null;
  } | null;
  readonly cap: {
    readonly dollars: number | null;
    readonly reserve: number | null;
    readonly solves: number | null;
    readonly rate: number | null;
    readonly cost: number | null;
    readonly capped: boolean | null;
  };
  readonly room: "saturated" | "unsolvable" | "open";
  readonly tallied: number;
  readonly apart: Readonly<Record<(typeof APART)[number], number>>;
  readonly reread: "step" | "no-step" | null;
  readonly kind: "starter" | "candidate";
  readonly epoch: number;
  readonly zone: Zone | null;
  readonly gap: { readonly old: SideGap; readonly fresh: SideGap } | null;
}

const numbers = (v: JsonValue | undefined) => (Array.isArray(v) && v.every(isNumber) ? v : null);
const count = (v: JsonValue | undefined) => (Array.isArray(v) ? v.length : 0);
const pOf = (p: number) => (p < 0.0001 ? p.toExponential(1) : p.toFixed(4));
const dollars = (v: number | null) => (v === null ? NOT_RECORDED : `$${v.toFixed(2)}`);
const share = (part: number, whole: number) => (whole === 0 ? "" : (part / whole).toFixed(2));

function testedIn(value: JsonValue | undefined): Tested | null {
  const set = asRecord(value);
  const [wins, losses, ties, p] = [set?.wins, set?.losses, set?.ties, set?.p];
  return isNumber(wins) && isNumber(losses) && isNumber(ties) && isNumber(p)
    ? { wins, losses, ties, p }
    : null;
}

function rowOf(
  session: string,
  data: JsonObject,
  level: number | null,
  start?: Start,
): Omit<Row, "zone" | "gap" | "epoch"> {
  const at = level ?? (isNumber(data.level) ? data.level : 0);
  const method = stepTestIn(start?.data);
  const pFor = (values: readonly number[]) => (method === "sign" ? signTestP(values) : wilcoxonP(values));
  const scored = asRecord(data.scored);
  const tested = testedIn(data.scored);
  const unbilled = numbers(scored?.unbilled);
  const sized = testedSet(scored, asRecord(data.frontier));
  const detected = sized?.detectable;
  const scores = tested === null ? [] : scoresIn(data.scored);
  const losses = scores.filter((o) => o < 0).length;
  const untied = scores.filter((o) => o !== 0).length;
  const noiseSet = asRecord(data.noise);
  const noiseDiffs = numbers(noiseSet?.differences);
  const noiseTested = testedIn(data.noise);
  const capObj = asRecord(start?.data.cap);
  const each = asNumber(data.solves);
  const tasks = Array.isArray(start?.data.tasks) ? start.data.tasks.length : null;
  const solves = tasks === null || each === null ? null : tasks * each;
  const rate = start?.rate ?? null;
  return {
    session,
    reading: isString(data.reading) ? data.reading : "unknown",
    old: isString(data.old) ? data.old : "",
    fresh: asString(data.fresh),
    level: at,
    test: method,
    screened: data.screened === true,
    solves: each,
    scored:
      tested === null
        ? null
        : {
            ...tested,
            detectable: isNumber(detected) || detected === null ? detected : undefined,
            falseRate: asNumber(sized?.falseRate),
          },
    unbilled: unbilled === null ? null : testOf(unbilled, method),
    frontier: testedIn(data.frontier),
    retained: data.retained === UNMEASURED ? UNMEASURED : testedIn(data.retained),
    aa:
      noiseSet === null || noiseDiffs === null || noiseTested === null
        ? null
        : {
            ...noiseTested,
            flips: asNumber(noiseSet.flips),
            omitted: noiseSet.judging === "omitted",
            step:
              noiseSet.judging === "omitted"
                ? false
                : isSignificant(numbers(noiseSet.unbilled) ?? noiseDiffs, at, method),
          },
    reverse: scores.length === 0 ? null : pFor(scores.map((o) => -o)),
    margin:
      scores.length === 0
        ? null
        : isSignificant(scores, at, method)
          ? { spare: spareOf(scores, at, method) }
          : { short: shortOf(scores, at, method) },
    need:
      scores.length === 0
        ? null
        : { losses, wins: equalNeed(losses, at), untied, most: equalMost(untied, at) },
    cap: {
      dollars: asNumber(capObj?.dollars),
      reserve: asNumber(capObj?.reserve),
      solves,
      rate,
      cost: solves === null || rate === null ? null : 2 * solves * rate,
      capped: isBoolean(data.capped) ? data.capped : null,
    },
    room: headroomStatus(data),
    tallied: count(data.versions),
    apart: {
      aside: count(data.aside),
      short: count(data.short),
      disputed: count(data.disputed),
      flagged: count(data.flagged),
      withdrawn: count(data.withdrawn),
    },
    reread: Array.isArray(scored?.differences)
      ? isSignificant(scoresIn(data.scored), at, method)
        ? "step"
        : "no-step"
      : null,
    kind: data.fresh === data.starter ? "starter" : "candidate",
  };
}

function pairedOf(pairs: readonly Paired[], bests: ReadonlyMap<string, number>): Pick<Row, "zone" | "gap"> {
  const gap = pairs.some(({ objective }) => objective !== undefined)
    ? { old: sideGap(pairs, "old", bests), fresh: sideGap(pairs, "fresh", bests) }
    : null;
  if (pairs.length === 0) return { zone: null, gap };
  const zone = {
    tasks: pairs.length,
    none: 0,
    some: 0,
    all: 0,
    valid: 0,
    solves: 0,
    validity: 0,
    code: 0,
    judge: 0,
    tied: 0,
  };
  for (const pair of pairs) {
    const valid = pair.old.filter(Boolean).length;
    zone.valid += valid;
    zone.solves += pair.old.length;
    zone[valid === 0 ? "none" : valid === pair.old.length ? "all" : "some"] += 1;
    zone[decidedBy(pair) ?? "tied"] += 1;
  }
  return { zone, gap };
}

function rowsOf(events: readonly LogEvent[], level: number | null, only: string | null): Row[] {
  const solves = ended(solvesIn(events));
  const starts = new Map(
    events.flatMap(({ kind, data }, at): [string, Start][] =>
      kind === "comparison.started" && isString(data.session)
        ? [[data.session, { data, rate: billedRate(solves.filter(({ finished }) => finished < at)) }]]
        : [],
    ),
  );
  const { bests } = poolOf(events);
  const promoted = events.flatMap(({ kind }, at) => (kind === "harness.promoted" ? [at] : []));
  return lastReports(events)
    .filter(({ session }) => only === null || session === only)
    .map((report) => ({
      ...rowOf(report.session, report.data, level, starts.get(report.session)),
      epoch: promoted.filter((at) => at < report.index).length,
      ...pairedOf(pairsReported(events, report), bests),
    }));
}

function sideLine({ ratio, atBest, read: gave, unread }: SideGap): string {
  const left = unread === 0 ? "" : `, ${String(unread)} unread`;
  return ratio === null
    ? `nothing read${left}`
    : `${ratio.toFixed(2)} x best, at it on ${String(atBest)} of ${String(gave)} tasks${left}`;
}

function rowLines(row: Row, called: Called): string[] {
  const apart = APART.flatMap((k) => (row.apart[k] === 0 ? [] : [`${String(row.apart[k])} ${k}`]));
  const { scored, unbilled, frontier, retained, aa, reverse, margin, need, cap, level, zone, gap } = row;
  const retainedSummary =
    retained === UNMEASURED
      ? UNMEASURED
      : retained === null
        ? "none"
        : `${formatTally(retained)} p=${pOf(retained.p)}`;
  const marginText =
    margin === null
      ? ""
      : "spare" in margin
        ? `a step with ${String(margin.spare)} of its largest wins to spare`
        : margin.short === null
          ? "no step with every loss turned to a win"
          : `${String(margin.short)} of its largest losses turned to wins read a step`;
  const most =
    need?.most === null || need === null
      ? `${String(need?.untied)} untied tasks read no step even all won`
      : `${String(need.untied)} untied tasks read a step at most at ${String(need.most.wins)}-${String(need.most.losses)}`;
  const rereadLine =
    row.reread === null
      ? `  read again: the report holds no frontier with its unbilled scores to read the step on${scored === null ? "" : `; its full score alone ${scored.p <= level ? "clears" : "does not clear"} ${String(level)}`}`
      : `  read again at ${String(level)} (${row.test}, isSignificant): ${row.reread}${row.reread === row.reading ? ", as recorded" : `, where the report recorded ${row.reading}`}`;
  const notes = [
    ...(row.test === "sign" ? ["test=sign"] : []),
    ...(row.screened ? ["screened after stage 1"] : []),
  ];
  return [
    `${row.session}  ${row.reading}  ${row.fresh === null ? "no candidate" : called(row.fresh)} vs ${called(row.old)}, ${row.solves === null ? "?" : String(row.solves)} rollouts per arm, alpha=${String(level)}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`,
    ...(scored === null
      ? ["  no tasks scored (no statistical test)"]
      : [
          `  scored ${formatTally(scored)} p=${pOf(scored.p)}, ${String(scored.wins + scored.losses)} untied${unbilled === null ? "" : `; unbilled ${formatTally(unbilled)} p=${pOf(unbilled.p)}`}`,
          `  80% power detectable win share: ${scored.detectable === undefined ? NOT_RECORDED : percent(scored.detectable)}; estimated false-positive rate: ${scored.falseRate === null ? NOT_RECORDED : `${(100 * scored.falseRate).toFixed(1)}%`}`,
          `  frontier ${frontier === null ? "none" : `${formatTally(frontier)} p=${pOf(frontier.p)}`}; retained ${retainedSummary}`,
        ]),
    aa === null
      ? "  A/A: not recorded"
      : aa.omitted
        ? `  A/A: judging omitted (code-only ${formatTally(aa)}, excluded from A/A rate)`
        : `  A/A ${formatTally(aa)}${aa.wins + aa.losses === 0 && aa.ties > 0 ? " (all tasks tied)" : ""}, flip rate ${percent(aa.flips)}, ${aa.step ? "false positive" : "no false positive"}`,
    ...(reverse === null || need === null
      ? []
      : [
          `  p read for the reference ${pOf(reverse)}; at ${String(level)}, ${marginText}; on equal margins ${String(need.losses)} ${need.losses === 1 ? "loss" : "losses"} need ${need.wins === null ? "more wins than any tally holds" : `${String(need.wins)} wins`}, and ${most}`,
        ]),
    `  ${cap.dollars === null ? "no cap recorded" : `cap ${dollars(cap.dollars)}${cap.reserve === null ? "" : ` (reserve ${dollars(cap.reserve)} per solve)`}`}; ${cap.solves === null ? "test rollouts not recorded" : `test (${String(cap.solves)} rollouts per arm at ${dollars(cap.rate)} per prior solve) estimated at ${dollars(cap.cost)}`}; capped ${cap.capped === null ? NOT_RECORDED : cap.capped ? "yes" : "no"}`,
    ...(zone === null
      ? []
      : [
          `  zone: reference none/some/every ${String(zone.none)}/${String(zone.some)}/${String(zone.all)} of ${String(zone.tasks)}, valid share ${share(zone.valid, zone.solves)}; untied by validity ${String(zone.validity)}, by code items ${String(zone.code)}, by judged criteria ${String(zone.judge)}, tied ${String(zone.tied)}`,
        ]),
    ...(gap === null ? [] : [`  gap: reference ${sideLine(gap.old)} | candidate ${sideLine(gap.fresh)}`]),
    `  reference headroom: ${row.room}; ${String(row.tallied)} scored${apart.length === 0 ? "" : `, ${apart.join(", ")}`}`,
    rereadLine,
  ];
}

export function readingLines(events: readonly LogEvent[], rows = rowsOf(events, null, null)): string[] {
  const called = calledBy(namesOf(events));
  const words = new Map<string, number>();
  for (const { reading } of rows) words.set(reading, (words.get(reading) ?? 0) + 1);
  const said = [...words].map(([word, n]) => `${String(n)} ${word}`).join(", ");
  const aaSteps = rows.filter(({ aa }) => aa?.step === true).length;
  const otherwise = rows.filter(({ reread, reading }) => reread !== null && reread !== reading).length;
  return [
    `${String(rows.length)} comparisons reported${rows.length === 0 ? "" : `: ${said}`}; ${String(aaSteps)} A/A read a step; ${String(otherwise)} read otherwise by this tree's isSignificant`,
    ...rows.flatMap((row) => rowLines(row, called)),
  ];
}

if (import.meta.main) {
  await runCommand(
    { name: "reading", usage: USAGE, options: OPTIONS, positionals: [1, 100] },
    async (args: CommandArgs) => {
      if (args.flag("zone")) {
        console.log(ZONE_HEADER);
        for (const { name, path } of await namedLogs(args.positionals)) {
          for (const { session, kind, epoch, reading, zone: z, aa } of rowsOf(read(path), null, null)) {
            if (z === null) continue;
            const aaUntied = aa === null || aa.omitted ? null : aa.wins + aa.losses;
            console.log(
              [
                name,
                session,
                kind,
                String(epoch),
                reading === "unknown" ? "" : reading,
                String(z.tasks),
                String(z.none),
                String(z.some),
                String(z.all),
                share(z.valid, z.solves),
                String(z.validity),
                String(z.code + z.judge),
                String(z.tied),
                share(z.validity + z.code + z.judge, z.tasks),
                ...(aa === null || aaUntied === null
                  ? ["", ""]
                  : [String(aaUntied), share(aaUntied, aaUntied + aa.ties)]),
              ].join("\t"),
            );
          }
        }
        return;
      }
      if (args.positionals.length > 1) args.die("one log or campaign name, or several with --zone");
      const level = args.number("level");
      if (level !== null && !(level > 0 && level < 1)) args.die("--level must be a number between 0 and 1");
      const only = args.value("comparison");
      const events = read(await logAcross(args.positionals[0] ?? ""));
      const rows = rowsOf(events, level, only);
      if (only !== null && rows.length === 0) {
        throw new CommandFailure(`no comparison ${only} reported in this log`);
      }
      console.log(readingLines(events, rows).join("\n"));
    },
  );
}
