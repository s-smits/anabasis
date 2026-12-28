#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, formatTally, runCommand } from "#skills/main/cli.ts";
import { namedLogs } from "#skills/main/logs.ts";
import { billedRate, type Called, calledBy, namesOf } from "#src/campaign/admission.ts";
import {
  decidedBy,
  isStepResult,
  type Paired,
  scoresIn,
  stepTestIn,
  type Tally,
  testedSet,
  testOf,
} from "#src/kernel/compare.ts";
import { CALL_KINDS, eventsOf, type LogEvent, readCompact } from "#src/kernel/log.ts";
import { headroomStatus, lastReports, pairsReported, poolOf } from "#src/kernel/reports.ts";
import { ended, solvesIn } from "#src/kernel/solves.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isBoolean,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  numberOf,
  textOf,
} from "#src/meta/json-shape.ts";
import { costText, percent } from "#src/meta/text.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { formatSideGap, sideGap } from "#tools/wri/pairs.ts";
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
type Start = { readonly data: JsonObject; readonly rate: number | null };
type Row = ReturnType<typeof rowsOf>[number];

const numbers = (v: JsonValue | undefined) => (Array.isArray(v) && v.every(isNumber) ? v : null);
const count = (v: JsonValue | undefined) => asArray(v).length;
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

function rowOf(session: string, data: JsonObject, level: number | null, start?: Start) {
  const at = level ?? numberOf(data.level);
  const method = stepTestIn(start?.data);
  const scored = asRecord(data.scored);
  const scoredVetoed = scored?.vetoed === true;
  const scoredThrifty = scored?.thrifty === true;
  const tested = testedIn(data.scored);
  const unbilled = numbers(scored?.unbilled);
  const sized = testedSet(scored, asRecord(data.frontier));
  const scores = tested === null ? [] : scoresIn(data.scored);
  const losses = scores.filter((o) => o < 0).length;
  const untied = scores.filter((o) => o !== 0).length;
  const noiseSet = asRecord(data.noise);
  const noiseDiffs = numbers(noiseSet?.differences);
  const noiseTested = testedIn(data.noise);
  const capObj = asRecord(start?.data.cap);
  const each = asNumber(data.solves);
  const solves = Array.isArray(start?.data.tasks) && each !== null ? start.data.tasks.length * each : null;
  const rate = start?.rate ?? null;
  return {
    session,
    reading: textOf(data.reading, "unknown"),
    old: textOf(data.old),
    fresh: asString(data.fresh),
    level: at,
    test: method,
    vetoed: scoredVetoed,
    thrifty: scoredThrifty,
    screened: data.screened === true,
    cost: costText({
      old: asNumber(asRecord(data.billed)?.old),
      fresh: asNumber(asRecord(data.billed)?.fresh),
    }),
    solves: each,
    scored:
      tested === null
        ? null
        : {
            ...tested,
            detectable:
              isNumber(sized?.detectable) || sized?.detectable === null ? sized.detectable : undefined,
            falseRate: asNumber(sized?.falseRate),
          },
    unbilled: unbilled === null ? null : testOf(unbilled, method),
    frontier: testedIn(data.frontier),
    retained: data.retained === "unmeasured" ? ("unmeasured" as const) : testedIn(data.retained),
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
                : isStepResult(
                    numbers(noiseSet.unbilled) ?? noiseDiffs,
                    at,
                    method,
                    noiseSet.vetoed === true,
                    noiseSet.thrifty === true,
                  ),
          },
    reverse:
      scores.length === 0
        ? null
        : testOf(
            scores.map((o) => -o),
            method,
          ).p,
    margin:
      scores.length === 0
        ? null
        : scoredThrifty && !scoredVetoed
          ? { thrifty: true as const }
          : !isStepResult(scores, at, method)
            ? { short: shortOf(scores, at, method) }
            : scoredVetoed
              ? { vetoed: scored?.dearer === true ? "its cost" : "material regression" }
              : { spare: spareOf(scores, at, method) },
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
    apart: APART.flatMap((k) => (count(data[k]) === 0 ? [] : [`${String(count(data[k]))} ${k}`])),
    reread: Array.isArray(scored?.differences)
      ? isStepResult(scoresIn(data.scored), at, method, scoredVetoed, scoredThrifty)
        ? ("step" as const)
        : ("no-step" as const)
      : null,
    kind: data.fresh === data.starter ? ("starter" as const) : ("candidate" as const),
  };
}

function pairedOf(pairs: readonly Paired[], bests: ReadonlyMap<string, number>) {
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

function rowsOf(events: readonly LogEvent[], level: number | null, only: string | null) {
  const solves = ended(solvesIn(events));
  const starts = new Map(
    eventsOf(events, "comparison.started").flatMap(({ index: at, event: { data } }): [string, Start][] =>
      isString(data.session)
        ? [[data.session, { data, rate: billedRate(solves.filter(({ finished }) => finished < at)) }]]
        : [],
    ),
  );
  const { bests } = poolOf(events);
  const promoted = eventsOf(events, "harness.promoted").map(({ index }) => index);
  return lastReports(events)
    .filter(({ session }) => only === null || session === only)
    .map((report) => ({
      ...rowOf(report.session, report.data, level, starts.get(report.session)),
      epoch: promoted.filter((at) => at < report.index).length,
      ...pairedOf(pairsReported(events, report), bests),
    }));
}

function rowLines(row: Row, called: Called): string[] {
  const { scored, unbilled, frontier, retained, aa, reverse, margin, need, cap, level, zone, gap } = row;
  const retainedSummary =
    retained === "unmeasured"
      ? "unmeasured"
      : retained === null
        ? "none"
        : `${formatTally(retained)} p=${pOf(retained.p)}`;
  const marginText =
    margin === null
      ? ""
      : "thrifty" in margin
        ? "a step (cheaper, no loss seen)"
        : "vetoed" in margin
          ? `no step (vetoed by ${margin.vetoed})`
          : "spare" in margin
            ? `a step with ${String(margin.spare)} of its largest wins to spare`
            : margin.short === null
              ? "no step with every loss turned to a win"
              : `${String(margin.short)} of its largest losses turned to wins read a step`;
  const most =
    need?.most == null
      ? `${String(need?.untied)} untied tasks read no step even all won`
      : `${String(need.untied)} untied tasks read a step at most at ${String(need.most.wins)}-${String(need.most.losses)}`;
  const rereadLine =
    row.reread === null
      ? `  read again: the report holds no frontier with its unbilled scores to read the step on${scored === null ? "" : `; its full score alone ${scored.p <= level ? "clears" : "does not clear"} ${String(level)}`}`
      : `  read again at ${String(level)} (${row.test}, isStepResult${row.vetoed ? ", vetoed" : row.thrifty ? ", thrifty" : ""}): ${row.reread}${row.reread === row.reading ? ", as recorded" : `, where the report recorded ${row.reading}`}`;
  const notes = [row.test === "sign" ? "test=sign" : "", row.screened ? "screened after stage 1" : ""].filter(
    Boolean,
  );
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
    ...(row.cost === null ? [] : [`  ${row.cost}`]),
    ...(zone === null
      ? []
      : [
          `  zone: reference none/some/every ${String(zone.none)}/${String(zone.some)}/${String(zone.all)} of ${String(zone.tasks)}, valid share ${share(zone.valid, zone.solves)}; untied by validity ${String(zone.validity)}, by code items ${String(zone.code)}, by judged criteria ${String(zone.judge)}, tied ${String(zone.tied)}`,
        ]),
    ...(gap === null
      ? []
      : [`  gap: reference ${formatSideGap(gap.old)} | candidate ${formatSideGap(gap.fresh)}`]),
    `  reference headroom: ${row.room}; ${String(row.tallied)} scored${row.apart.length === 0 ? "" : `, ${row.apart.join(", ")}`}`,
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
    `${String(rows.length)} comparisons reported${rows.length === 0 ? "" : `: ${said}`}; ${String(aaSteps)} A/A read a step; ${String(otherwise)} read otherwise by this tree's isStepResult`,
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
          for (const { session, kind, epoch, reading, zone: z, aa } of rowsOf(
            readCompact(path, CALL_KINDS),
            null,
            null,
          )) {
            if (z === null) continue;
            const aaUntied = aa === null || aa.omitted ? null : aa.wins + aa.losses;
            const cols = [
              name,
              session,
              kind,
              epoch,
              reading === "unknown" ? "" : reading,
              z.tasks,
              z.none,
              z.some,
              z.all,
              share(z.valid, z.solves),
              z.validity,
              z.code + z.judge,
              z.tied,
              share(z.validity + z.code + z.judge, z.tasks),
              ...(aa === null || aaUntied === null
                ? ["", ""]
                : [aaUntied, share(aaUntied, aaUntied + aa.ties)]),
            ];
            console.log(cols.map(String).join("\t"));
          }
        }
        return;
      }
      if (args.positionals.length > 1) args.die("one log or campaign name, or several with --zone");
      const level = args.number("level");
      if (level !== null && !(level > 0 && level < 1)) args.die("--level must be a number between 0 and 1");
      const only = args.value("comparison");
      const events = readCompact(await logAcross(args.positionals[0] ?? ""), CALL_KINDS);
      const rows = rowsOf(events, level, only);
      if (only !== null && rows.length === 0)
        throw new CommandFailure(`no comparison ${only} reported in this log`);
      console.log(readingLines(events, rows).join("\n"));
    },
  );
}
